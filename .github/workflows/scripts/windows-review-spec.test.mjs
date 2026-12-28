import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { prepareReview, verifiedEvaluator } from './windows-review-spec.mjs';

test('CI plans a long specification without truncating it or invoking a provider', t => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-spec-')));
  t.after(() => rmSync(cwd,{recursive:true,force:true,maxRetries:5}));
  const git = ['git'];
  const checked = ([exe,...args]) => execFileSync(exe,args,{cwd,encoding:'utf8'});
  const cli = resolve(import.meta.dirname,'../../../bin/forge.mjs');
  const forge = (...args) => JSON.parse(checked([process.execPath,cli,...args,'--json']));
  checked(['git','init','-q','-b','main']);
  checked(['git','config','core.autocrlf','true']);
  checked(['git','-c','user.name=CI','-c','user.email=ci@example.invalid','commit','-qm','base','--allow-empty']);
  forge('init',cwd);
  const text = '境界値と例外を検証する。\n'.repeat(100) + 'end of specification\n';
  const {files,inputs} = prepareReview({cwd,checked,git,forge},text);
  assert.equal(checked(['git','show','HEAD:SPEC.md']),text);
  assert.deepEqual(files,['--review-file','add.mjs','--review-file','SPEC.md']);
  assert.match(inputs.inputs_sha256,/^[a-f0-9]{64}$/);
});

test('a stale, same-vendor, unrecorded or mutating review cannot pass', () => {
  const inputs = {inputs_sha256:'a'.repeat(64)};
  const row = {model_family:'openai', verdict:'PASS',review_inputs_sha256:inputs.inputs_sha256,
    session_sha256:'b'.repeat(64),digest_before:'c'.repeat(64),digest_after:'c'.repeat(64)};
  const receipt = {status:'PASS',independence:'INDEPENDENT',evaluators:[row]};
  assert.equal(verifiedEvaluator(receipt,inputs),row);
  for (const patch of [{verdict:'BLOCKED'},{model_family:'anthropic'},{session_sha256:''},{session_sha256:'x'},{digest_before:'x',digest_after:'x'},
    {review_inputs_sha256:'d'.repeat(64)},{digest_after:'e'.repeat(64)}]) {
    assert.throws(()=>verifiedEvaluator({...receipt,evaluators:[{...row,...patch}]},inputs));
  }
  assert.throws(()=>verifiedEvaluator({...receipt,independence:'FALLBACK'},inputs));
});
