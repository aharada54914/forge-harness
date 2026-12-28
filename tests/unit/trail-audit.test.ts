import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runKetchup, validateDeliveryAudit } from '../../src/overdrive/engine.ts';
import { appendDecisionRow } from '../../src/ledger/worktree-digest.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { put, runFixture, tempRepo } from './fixtures.ts';

test('delivery replays the selected custom session and rejects changed reviewer evidence', t => {
  const root = tempRepo(t);
  const run = runFixture();
  const row = { run_id:run.run_id,phase:'arena',decision:'checked',why:'candidate succeeded',evidence:'[]',result:'PASS' };
  appendDecisionRow(root,run.change_id,row);
  const dir = 'changes/'+run.change_id;
  const ledgerHash = sha256Hex(readFileSync(root+'/'+dir+'/decisions.tsv'));
  const file = dir+'/custom-session.jsonl';
  const reviewerFile = dir+'/mock-reviewer.jsonl';
  const response = {verdict:'PASS', decisions_tsv_sha256:ledgerHash, checked_evidence:['arena:'+sha256Hex(row.evidence)], findings:[]};
  const raw = JSON.stringify({session_id:'fixture-review',message:JSON.stringify(response)})+'\n';
  const review = {reviewer_model:'gpt-fixture',implementation_model:'gemini-fixture',reviewer_session:'fixture-review',
    implementation_session:'fixture-author',reviewer_session_path:reviewerFile,reviewer_session_sha256:sha256Hex(raw),
    decisions_tsv_sha256:ledgerHash,response};
  put(root,reviewerFile,raw);
  put(root,file,JSON.stringify(row)+'\n'+JSON.stringify(review)+'\n');
  assert.equal(runKetchup(root,run.change_id,{transcriptPath:file}).audit_status,'VERIFIED');
  assert.equal(validateDeliveryAudit(root,run).audit_status,'VERIFIED');
  put(root,reviewerFile,'{}\n');
  assert.throws(() => validateDeliveryAudit(root,run),/forge trail-audit/);
  assert.equal(runKetchup(root,run.change_id,{transcriptPath:file}).audit_status,'UNAUDITED');
});
