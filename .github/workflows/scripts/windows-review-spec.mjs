import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function prepareReview({cwd, checked, git, forge}, text) {
  // The goal is a 512-character summary. Bind the full specification to the
  // reviewed Git tree and include it explicitly in the evaluator's checkout.
  const spec = 'SPEC.md';
  writeFileSync(join(cwd,spec),text,{flag:'wx'});
  checked([...git,'-c','core.autocrlf=false','add','--',spec],'git add spec');
  checked([...git,'-c','core.autocrlf=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Record specification','--',spec],'git commit spec');
  if (checked([...git,'show','HEAD:'+spec],'git show spec') !== text) throw Error('Specification changed.');
  const plan = forge('plan','--goal','Fix add(a,b) according to SPEC.md and verify with node --test.',
    '--risk-tier','tier-1','--check','node --test');
  const args = ['eval','--change',plan.changeId,'--phase','spec'];
  const inputs = forge(...args,'--print-inputs');
  return {args, inputs, files:['--review-file','add.mjs','--review-file',spec]};
}

export function verifiedEvaluator(review, inputs) {
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const row = review.evaluators?.[0];
  if (review.status !== 'PASS' || review.independence !== 'INDEPENDENT' || row?.model_family !== 'openai' ||
      row.verdict !== 'PASS' || !digest(inputs.inputs_sha256) || row.review_inputs_sha256 !== inputs.inputs_sha256 || !digest(row.session_sha256) ||
      !digest(row.digest_before) || row.digest_before !== row.digest_after) throw Error('Independent review was not verified.');
  return row;
}
