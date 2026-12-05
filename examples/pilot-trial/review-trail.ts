import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/pure/jcs.ts';

type Decision = { run_id: string; phase: string; decision: string; result: string; evidence: string };
interface PilotReviewInput {
  root: string;
  scratch: string;
  transcript: Decision[];
  implementation: { implementation_model: string; result: { conversation_id: string; response: string } };
  commits: string;
  deliveredSource: string;
}

// The reviewer receives only synthetic trial material in its prompt. The provider CLI
// uses its own login, outside the temporary Codex profile used to test hook registration.
export function reviewPilotTrail(input: PilotReviewInput) {
  const { root, scratch, implementation, transcript, commits, deliveredSource } = input;
  const reviewerModel = 'gpt-6.2-sol';
  const ledger = readFileSync(join(root, 'changes/CHG-001/decisions.tsv'), 'utf8');
  const decisionsHash = sha256Hex(ledger);
  const evidence = transcript.map(({ evidence: ref }) => {
    assert.match(ref, /^changes\/CHG-001\/evidence\/[a-f0-9]{64}\.json$/);
    const bytes = readFileSync(join(root, ref));
    return { path: ref, sha256: sha256Hex(bytes), contents: JSON.parse(bytes.toString('utf8')) };
  });
  const bundle = { decisions_tsv: ledger, decisions_tsv_sha256: decisionsHash, transcript, commits,
    evidence, delivered_source: deliveredSource, pricing_implementation: implementation };
  const reviewDir = join(scratch, 'review');
  mkdirSync(reviewDir);
  const schema = join(reviewDir, 'schema.json');
  const output = join(reviewDir, 'verdict.json');
  const fields = { verdict: { type: 'string', enum: ['PASS', 'GAP'] }, decisions_tsv_sha256: { type: 'string' },
    checked_evidence: { type: 'array', items: { type: 'string' } }, findings: { type: 'array', items: { type: 'string' } } };
  writeFileSync(schema, JSON.stringify({ type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false }));
  const instructions = [
    'Independently audit this synthetic order application trial. Use only the supplied bundle, without tools.',
    'Compare each ledger row, in order, to the session transcript, evidence content/hash and reachable commit graph.',
    'Check phase transitions, evidence filenames and file hashes, command outcomes, observed merge and delivered pricing repair.',
    'The author receipt covers the pricing statement. Genesis, trial orchestration and test scaffolding are deterministic fixtures.',
    'Return PASS only for complete agreement. Copy the ledger digest, list each checked evidence path in ledger order, and put only discrepancies in findings. Use an empty findings array for PASS.',
  ].join('\n');
  const run = spawnSync('codex', ['exec', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
    '--skip-git-repo-check', '--model', reviewerModel, '--output-schema', schema, '-o', output, '--json', '-'],
    { cwd: reviewDir, encoding: 'utf8', input: instructions + '\n' + JSON.stringify(bundle), timeout: 180_000, maxBuffer: 4 << 20 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error('Codex pilot audit failed: ' + (run.stderr || run.stdout).slice(-1200));
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const session = events.find(e => e.type === 'thread.started')?.thread_id;
  assert.equal(typeof session, 'string', 'Missing Codex reviewer session');
  const review = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(review.verdict, 'PASS', JSON.stringify(review.findings));
  assert.equal(review.decisions_tsv_sha256, decisionsHash);
  assert.deepEqual(review.checked_evidence, transcript.map(row => row.evidence));
  assert.deepEqual(review.findings, []);
  return { reviewer_model: reviewerModel, implementation_model: implementation.implementation_model,
    implementation_session: implementation.result.conversation_id, reviewer_session: session,
    decisions_tsv_sha256: decisionsHash, bundle_sha256: sha256Hex(JSON.stringify(bundle)), response: review };
}
