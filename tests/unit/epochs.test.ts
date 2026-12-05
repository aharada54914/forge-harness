import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireLock, initChangeLedger, readState, repairProjectionUnderLock, writeStateAtomic } from '../../src/ledger/epoch-store.ts';
import { date, runFixture, sha, tempRepo } from './fixtures.ts';

const ledger = new URL('../../src/ledger/epoch-store.ts', import.meta.url).href;
const id = 'CHG-001';
function setup(t: TestContext) {
  const root = tempRepo(t);
  const history = [{from:'INIT',to:'SCOPING',timestamp:date,actor:'kernel',git_sha:sha}] as const;
  initChangeLedger(root, runFixture({state:'SCOPING',history:[...history]}));
  const dir = join(root,'changes',id);
  return { root, slot: (n: number) => join(dir, '.epochs', 'epoch-' + String(n).padStart(20,'0') + '.json'), projection: join(dir, 'state.json') };
}
function child(root: string, body: string) {
  return spawnSync(process.execPath, ['--input-type=module','-e', body, root], { encoding:'utf8', timeout:10000 });
}
test('hotfix genesis persists its expedited edge and justification in state.json', t => {
  const root = tempRepo(t);
  const reason = 'Reconcile order processing outage';
  initChangeLedger(root, runFixture({
    change_kind: 'hotfix', risk_tier: 'tier-2', hotfix_justification: reason,
    history: [{from: null, to: 'INIT', timestamp: date, actor: 'kernel', git_sha: sha}],
  }));
  const projection = JSON.parse(readFileSync(join(root, 'changes', id, 'state.json'), 'utf8'));
  assert.equal(projection.state, 'HOTFIX_EXPEDITED');
  assert.equal(projection.events[0].from, 'INIT');
  assert.equal(projection.events[0].to, 'HOTFIX_EXPEDITED');
  assert.equal(projection.hotfix_justification, reason);
  assert.equal(readState(root, id).hotfix_justification, reason);
});
test('stale owner cannot commit or renew after evictor wins the next slot', t => {
  const { root, slot } = setup(t);
  const owner = acquireLock(root,id,100);
  try {
    const result = child(root, `
      import { writeStateAtomic } from ${JSON.stringify(ledger)};
      writeStateAtomic(process.argv[1], 'CHG-001', run => ({...run,open_questions_count:3}));
    `);
    assert.equal(result.status,0,result.stderr);
    const fence = JSON.parse(readFileSync(slot(2),'utf8'));
    assert.equal(fence.kind,'evicted');
    assert.equal(fence.evicted_nonce, owner.nonce);
    assert.equal(JSON.parse(readFileSync(slot(3),'utf8')).base_fencing_token,1);
    assert.throws(() => owner.renew(), {code:'FENCED_LOCK_LOST'});
    assert.throws(() => writeStateAtomic(root,id,r => ({...r,open_questions_count:7})), { code:'FENCED_LOCK_LOST' });
    assert.equal(readState(root,id).open_questions_count,3);
  } finally { owner.release(); }
});
for (const stage of ['before link','after link']) {
  test('process death ' + stage + ' leaves a recoverable authoritative chain', t => {
    const {root, projection} = setup(t);
    const result = child(root, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const realLink = fs.linkSync;
      fs.linkSync = function(source, target) {
        if (!target.endsWith('epoch-00000000000000000002.json')) return realLink(source,target);
        if (${JSON.stringify(stage)} === 'after link') realLink(source,target);
        process.kill(process.pid,'SIGKILL');
      };
      syncBuiltinESMExports();
      const {writeStateAtomic} = await import(${JSON.stringify(ledger)});
      writeStateAtomic(process.argv[1],'CHG-001',run => ({...run,open_questions_count:1}));
    `);
    assert.equal(result.signal,'SIGKILL',result.stderr);
    assert.equal(JSON.parse(readFileSync(projection,'utf8')).fencing_token,1);
    const expected = stage === 'after link' ? 2 : 1;
    assert.equal(readState(root,id).fencing_token,expected);
    assert.equal(repairProjectionUnderLock(root,id).fencing_token,expected);
    assert.equal(JSON.parse(readFileSync(projection,'utf8')).fencing_token,expected);
    assert.equal(writeStateAtomic(root,id,r => r).fencing_token,expected+2);
  });
}
test('chain validation rejects previous hash tampering and a non-contiguous fencing token', t => {
  const {root, slot} = setup(t);
  writeStateAtomic(root,id,r => r);
  const original = JSON.parse(readFileSync(slot(2),'utf8'));
  writeFileSync(slot(2),JSON.stringify({...original,prev_state_sha256:'0'.repeat(64)}));
  assert.throws(() => readState(root,id), {code:'EPOCH_CHAIN_BROKEN'});
  const jump = {...original, fencing_token:999999, state:{...original.state,fencing_token:999999}};
  writeFileSync(slot(2),JSON.stringify(jump));
  assert.throws(() => readState(root,id), {code:'EPOCH_CHAIN_BROKEN'});
  renameSync(slot(2),slot(999999));
  assert.throws(() => readState(root,id), {code:'EPOCH_CHAIN_BROKEN'});
});
