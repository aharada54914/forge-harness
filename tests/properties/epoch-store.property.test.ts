// P4 — fenced epoch store and crash-safe hash chain (653d4a3/c1ee933 epoch-store.ts: link(2) slots,
// prev_state_sha256 / prev_runtime_sha256 chain, contiguous fencing tokens, eviction tombstones).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  acquireLock, initChangeLedger, readState, verifyCommittedProjection, writeStateAtomic,
} from '../../src/ledger/epoch-store.ts';
import { jcsSha256 } from '../../src/pure/jcs.ts';
import { date, runFixture, sha, tempRepo } from '../unit/fixtures.ts';
import { array, elements, hex, int, property, propertyAsync, record, stringOf, tuple, unicode } from './shrinking-pbt.ts';

const id = 'CHG-001';
const ledgerModule = new URL('../../src/ledger/epoch-store.ts', import.meta.url).href;
const slotName = (n: number) => 'epoch-' + String(n).padStart(20, '0') + '.json';

function ledger(t: TestContext) {
  const root = tempRepo(t);
  initChangeLedger(root, runFixture({ state: 'SCOPING', history: [{ from: 'INIT', to: 'SCOPING', timestamp: date, actor: 'kernel', git_sha: sha }] }));
  const epochs = join(root, 'changes', id, '.epochs');
  return { root, epochs, slot: (n: number) => join(epochs, slotName(n)) };
}

/** Ledgers with K committed writes are built once (each commit fsyncs) and copied per case. */
function prebuilt(t: TestContext) {
  const built = new Map<number, string>();
  return (writes: number) => {
    let source = built.get(writes);
    if (!source) {
      source = ledger(t).root;
      for (let i = 0; i < writes; i++) writeStateAtomic(source, id, run => ({ ...run, open_questions_count: i + 1 }));
      built.set(writes, source);
    }
    const root = mkdtempSync(join(tmpdir(), 'forge-epoch-copy-'));
    cpSync(source, root, { recursive: true });
    const epochs = join(root, 'changes', id, '.epochs');
    return { root, slot: (n: number) => join(epochs, slotName(n)) };
  };
}

const orphan = record({
  where: elements('staging', 'epochs'),
  name: elements('tmp-0d6f.json', 'epoch-1.json', 'epoch-00000000000000000001.json.tmp', '.DS_Store', 'epoch-x.json', 'tmp-partial'),
  body: unicode({ maxLength: 40 }),
});

type Tamper = 'prev-hash' | 'token' | 'gap' | 'far' | 'state' | 'base' | 'runtime' | 'nonce';
const tamperCase = record({
  writes: array(int(0, 50), { minLength: 1, maxLength: 4 }),
  orphans: array(orphan, { maxLength: 4 }),
  kind: elements<Tamper>('prev-hash', 'token', 'gap', 'far', 'state', 'base', 'runtime', 'nonce'),
  victim: int(0, 1000),
  delta: int(1, 1_000_000),
  digest: hex(64),
  text: stringOf('abcdefghijklmnopqrstuvwxyz', { minLength: 1, maxLength: 8 }),
});

const BROKEN = /^(?:EPOCH_CHAIN_BROKEN|STATE_INVALID)$/;

test('P4: committed epochs form a contiguous, monotonic, hash-linked chain that ignores orphaned staging files', t => {
  property(t, tamperCase, c => {
    const { root, epochs, slot } = ledger(t);
    for (const o of c.orphans) {
      const dir = o.where === 'staging' ? join(epochs, '.staging') : epochs;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, o.name), o.body);
    }
    let last = 0;
    for (const open of c.writes) {
      const next = writeStateAtomic(root, id, run => ({ ...run, open_questions_count: open }));
      last = open;
      assert.equal(next.open_questions_count, open);
    }
    const total = c.writes.length + 1;
    const run = readState(root, id);
    assert.equal(run.fencing_token, total);
    assert.equal(run.open_questions_count, last);
    assert.deepEqual(readdirSync(epochs).filter(n => /^epoch-\d{20}\.json$/.test(n)).sort(),
      Array.from({ length: total }, (_, i) => slotName(i + 1)));
    let previous: { state: unknown; runtime?: unknown } | undefined;
    for (let n = 1; n <= total; n++) {
      const rec = JSON.parse(readFileSync(slot(n), 'utf8'));
      assert.equal(rec.kind, 'commit');
      assert.equal(rec.fencing_token, n);
      assert.equal(rec.state.fencing_token, n);
      assert.equal(rec.base_fencing_token, n - 1);
      assert.equal(rec.prev_state_sha256, previous ? jcsSha256(previous.state) : jcsSha256(null));
      if (previous?.runtime) assert.equal(rec.prev_runtime_sha256, jcsSha256(previous.runtime));
      assert.equal(rec.prev_epoch_sha256, previous ? jcsSha256(previous) : null);
      previous = rec;
    }
    assert.equal(verifyCommittedProjection(root, id).fencing_token, total);
    rmSync(root, { recursive: true, force: true });
  }, { runs: 12 });
});

test('P4: any tampered, renamed, missing or re-tokened epoch is rejected by readers and writers alike', t => {
  const copy = prebuilt(t);
  property(t, tamperCase, c => {
    const { root, slot } = copy(c.writes.length);
    const total = c.writes.length + 1;
    // Earlier slots are vouched for by their successor; the newest slot is vouched for by state.json.
    const victim = 1 + (c.victim % (total - 1));
    const file = slot(victim);
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    switch (c.kind) {
      case 'prev-hash':
        if (c.digest === rec.prev_state_sha256) return;
        rec.prev_state_sha256 = c.digest;
        break;
      case 'token':
        rec.fencing_token += c.delta;
        rec.state.fencing_token += c.delta;
        break;
      case 'gap':
        rmSync(file);
        break;
      case 'far':
        renameSync(slot(total), slot(total + 1 + c.delta));
        break;
      case 'state':
        rec.state.feature = String(rec.state.feature) + '-' + c.text;
        break;
      case 'base':
        rec.base_fencing_token = victim - 1 + c.delta;
        break;
      case 'runtime':
        rec.runtime = { ...rec.runtime, open_questions_count: (rec.runtime?.open_questions_count ?? 0) + c.delta };
        break;
      case 'nonce':
        rec.owner_nonce = '';
        break;
    }
    if (!['gap', 'far'].includes(c.kind)) writeFileSync(file, JSON.stringify(rec));
    const fails = (fn: () => unknown) => assert.throws(fn, (e: { code?: string }) => BROKEN.test(e.code ?? ''), c.kind);
    fails(() => readState(root, id));
    fails(() => writeStateAtomic(root, id, run => run));
    rmSync(root, { recursive: true, force: true });
  }, { runs: 80 });
});

test('P4: the newest epoch cannot diverge from the committed state.json projection', t => {
  const copy = prebuilt(t);
  property(t, tuple(int(0, 4), stringOf('abcdefghij', { minLength: 1, maxLength: 6 })), ([writes, suffix]) => {
    const { root, slot } = copy(writes);
    const newest = slot(writes + 1);
    const rec = JSON.parse(readFileSync(newest, 'utf8'));
    rec.state.feature = String(rec.state.feature) + '-' + suffix;
    writeFileSync(newest, JSON.stringify(rec));
    assert.throws(() => verifyCommittedProjection(root, id), (e: { code?: string }) => BROKEN.test(e.code ?? ''));
    rmSync(root, { recursive: true, force: true });
  }, { runs: 40 });
});

test('P4: a lease owner fenced out by an evictor can never commit or renew with its stale token', async t => {
  await propertyAsync(t, tuple(int(40, 150), int(1, 9), int(10, 30)), ([ttl, evictorValue, staleValue]) => {
    const { root, slot } = ledger(t);
    const owner = acquireLock(root, id, ttl);
    try {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { writeStateAtomic } from ${JSON.stringify(ledgerModule)};
        writeStateAtomic(process.argv[1], 'CHG-001', run => ({...run, open_questions_count: ${evictorValue}}));
      `, root], { encoding: 'utf8', timeout: 15000 });
      assert.equal(child.status, 0, child.stderr);
      const tombstone = JSON.parse(readFileSync(slot(2), 'utf8'));
      assert.equal(tombstone.prev_epoch_sha256, jcsSha256(JSON.parse(readFileSync(slot(1), 'utf8'))));
      assert.equal(JSON.parse(readFileSync(slot(3), 'utf8')).prev_epoch_sha256, jcsSha256(tombstone));
      assert.equal(tombstone.kind, 'evicted');
      assert.equal(tombstone.evicted_nonce, owner.nonce);
      assert.equal(JSON.parse(readFileSync(slot(3), 'utf8')).base_fencing_token, 1);
      assert.throws(() => owner.renew(), { code: 'FENCED_LOCK_LOST' });
      assert.throws(() => writeStateAtomic(root, id, run => ({ ...run, open_questions_count: staleValue })), { code: 'FENCED_LOCK_LOST' });
      const run = readState(root, id);
      assert.equal(run.open_questions_count, evictorValue);
      assert.equal(run.fencing_token, 3);
    } finally {
      owner.release();
      rmSync(root, { recursive: true, force: true });
    }
  }, { runs: 3 });
});
