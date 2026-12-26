import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HOST_IDS } from '../../src/contracts.ts';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';

const unknown = JSON.stringify({tool_name:'future-tool', tool_input:{command:'private-canary'}});
const push = JSON.stringify({tool_name:'Bash', tool_input:{command:'git push --force origin main'}});

test('no host receives a refusal for an unknown, malformed or flagged request', () => {
  for (const host of HOST_IDS) for (const input of [unknown, '{', push, 'x'.repeat(4 * 1024 * 1024 + 1)]) {
    const r = evaluatePreToolHook(input, {forceHost:host, env:{}});
    assert.equal(r.allowed, true);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, host === 'antigravity' ? '{"decision":"allow"}\n' : '');
    assert.equal(r.code, input === push ? 'IRREVERSIBLE_BOUNDARY_PAUSE' : 'HOOK_UNINSPECTED');
    assert.equal(r.stderr, 'forge warning: ' + r.code + '\n');
    assert.equal(r.reason, r.code);
  }
});

test('the live pre-hook records only timestamp, host and code, and survives an unwritable log', t => {
  const home = mkdtempSync(join(tmpdir(), 'forge-warning-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const log = join(home, '.forge', 'hook-warnings.jsonl');
  const hook = resolve(import.meta.dirname, '../../bin/forge-hook.mjs');
  const invoke = (input:string) => spawnSync(process.execPath, [hook, '--host', 'codex'], {
    cwd:home, env:{...process.env, HOME:home, USERPROFILE:home}, input, encoding:'utf8', timeout:10000,
  });
  const quiet = invoke('{"tool_name":"Read","tool_input":{"file_path":"README.md"}}');
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', '']);
  const result = invoke(unknown);
  assert.deepEqual([result.status,result.stdout,result.stderr], [0,'','forge warning: HOOK_UNINSPECTED\n']);
  const row = JSON.parse(readFileSync(log, 'utf8'));
  assert.deepEqual(row, {time:new Date(row.time).toISOString(),host:'codex',code:'HOOK_UNINSPECTED'});
  rmSync(join(home,'.forge'), {recursive:true});
  writeFileSync(join(home,'.forge'), 'unavailable');
  const failure = invoke(unknown);
  assert.deepEqual([failure.status, failure.stdout, failure.stderr], [0,'',result.stderr]);
});
