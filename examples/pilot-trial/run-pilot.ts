import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../../src/packs/yaml.ts';
import { validateAgainstSchemaFile } from '../../src/pure/schema-validator.ts';
import { registerPilotHook } from './codex-profile.ts';
import { reviewPilotTrail } from './review-trail.ts';

const harness = fileURLToPath(new URL('../../', import.meta.url));
const fixture = join(import.meta.dirname, 'fixture');
const defaultTarget = '/tmp/forge-pilot-order-app';
const target = process.argv[2] ?? defaultTarget;
const reportFile = join(harness, 'reports', 'pilot-trial-report.json');
// Only an earlier completed trial at the conventional destination can be archived.
let previousProject: string | undefined;
if (!process.argv[2] && lstatSync(defaultTarget, { throwIfNoEntry: false })) {
  assert.ok(lstatSync(defaultTarget).isDirectory(), 'Default pilot destination is not a directory');
  assert.ok(lstatSync(join(defaultTarget, '.git'), { throwIfNoEntry: false })?.isDirectory(), 'Unrecognized pilot checkout');
  assert.ok(lstatSync(join(defaultTarget, 'status.html'), { throwIfNoEntry: false })?.isFile(), 'Prior pilot did not finish');
  const subjects = spawnSync('git', ['-C', defaultTarget, 'log', '-1', '--format=%s', 'HEAD'], { encoding: 'utf8' });
  assert.equal(subjects.status, 0);
  assert.equal(subjects.stdout.trim(), 'Deliver order pricing in pilot repository', 'Unrecognized pilot HEAD');
  const status = readFileSync(join(defaultTarget, 'status.html'), 'utf8').match(/id="snapshot">([^<]+)<\/script>/);
  assert.ok(status, 'Unrecognized pilot dashboard');
  const snapshot = JSON.parse(status[1]);
  assert.equal(snapshot.schema, 'forge-dashboard/v1');
  assert.ok(snapshot.data.items.some((item: { id: string; state: string; title: string }) =>
    item.id === 'CHG-001' && item.state === 'DELIVERED' && item.title === 'Charge each purchased order unit and reject invalid quantities.'));
  previousProject = mkdtempSync(defaultTarget + '.previous-');
  renameSync(defaultTarget, previousProject);
  console.log('Previous pilot preserved at ' + previousProject);
}
mkdirSync(target, { mode: 0o700 });
const root = realpathSync(target);
const home = mkdtempSync(join(tmpdir(), 'forge-pilot-profile-'));
const profile = join(home, '.codex');
mkdirSync(profile, { mode: 0o700 });
const env = {
  PATH: process.env.PATH, HOME: home, CODEX_HOME: profile, LANG: 'C', NO_COLOR: '1',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Order pilot', GIT_AUTHOR_EMAIL: 'pilot@localhost',
  GIT_COMMITTER_NAME: 'Order pilot', GIT_COMMITTER_EMAIL: 'pilot@localhost',
};
const steps: Array<{argv: string[]; status: number | null}> = [];
const report: Record<string, unknown> = { project: root, previous_project: previousProject, started_at: new Date().toISOString(), steps };
function command(exe: string, args: string[], expected = 0, input?: string) {
  const r = spawnSync(exe, args, { cwd: root, env, encoding: 'utf8', input, timeout: 90_000, maxBuffer: 4 << 20 });
  steps.push({ argv: [exe, ...args], status: r.status });
  if (r.error) throw r.error;
  if (r.status !== expected) throw new Error(`${args.join(' ')} returned ${r.status}, expected ${expected}\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
}
function forge(args: string[], expected = 0) {
  return JSON.parse(command(process.execPath, [join(harness, 'bin', 'forge.mjs'), ...args, '--json'], expected));
}
function put(path: string, body: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
function observeStamp(run: { run_id: string; change_id: string; history: {from: string; to: string; evidence_sha256: string}[] }) {
  return run.history.map(e => ({run_id: run.run_id, phase: e.from, decision: e.to, result: e.to,
    evidence: `changes/${run.change_id}/evidence/${e.evidence_sha256}.json`}));
}
function git(...args: string[]) { return command('git', args); }

try {
  const hosts = ['claude-code', 'codex', 'copilot', 'antigravity'];
  const installArgs = ['plugin', 'install', '--only', 'claude,codex,copilot,agy'];
  const dry = forge([...installArgs, '--dry-run']);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.steps.map((step: {host: string}) => step.host), hosts);
  const staged = forge([...installArgs, '--stage-only']);
  assert.equal(staged.ok, true);
  assert.deepEqual(staged.steps.map((step: {host: string}) => step.host), hosts);
  for (const step of staged.steps) {
    assert.equal(step.stagedDir, join(harness, '.forge/staged-plugins', step.host, 'forge-harness'));
    assert.deepEqual(step.results, []);
    const output = command(process.execPath, [join(step.stagedDir, 'entry.mjs'), '--host', step.host, '--cwd', root],
      step.host === 'antigravity' ? 0 : 2, '{}');
    const verdict = JSON.parse(output);
    assert.equal(verdict.decision ?? verdict.permissionDecision ?? verdict.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(output, /HOOK_FAIL_CLOSED/);
  }
  report.plugins = { dry_run: dry.ok, staged: staged.steps.map((step: {stagedDir: string}) => step.stagedDir) };
  git('init', '-b', 'main');
  git('config', 'forge.targetBranch', 'main');
  cpSync(join(fixture, '.gitignore'), join(root, '.gitignore'));
  const init = forge(['init']);
  assert.equal(init.status, 'PASS');
  assert.equal(init.native.built, true);
  const synced = forge(['manifest', 'sync', '--check']);
  assert.equal(synced.ok, true);
  const files = ['.claude/settings.json', '.codex/hooks.json', '.github/hooks/forge-hooks.json', '.agents/hooks.json'];
  for (const file of files) assert.ok(existsSync(join(root, file)), file);
  report.host_adapters = files;
  report.codex_trusted_hook = await registerPilotHook(root, profile, env);
  assert.equal(forge(['doctor', '--isolation-preflight']).ok, true);
  git('add', '-A');
  git('commit', '-qm', 'Initialize order workspace with four Forge adapters');
  const baseline = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'feature/order-pricing');
  cpSync(fixture, root, { recursive: true });

  assert.equal(forge(['domain', 'validate']).status, 'PASS');
  const statechart = forge(['domain', 'statechart', 'domain/Order.tla', '--mutations', 'domain/Order.mutations', '--name', 'order']);
  assert.equal(statechart.gateCalibrationVerified, true);
  assert.equal(statechart.mutants.length, 3);
  assert.ok(statechart.mutants.every((m: {status: string}) => m.status === 'KILLED'));
  report.domain = { tier: 'full', checker: statechart.checker, verdict: statechart.verdict, mutants: statechart.mutants };
  const intents = ['aws', 'azure'].map(provider => {
    const file = 'infra/' + provider + '/orders/cloud-intent.yaml';
    const checked = validateAgainstSchemaFile('cloud-intent.schema.json', parseYaml(readFileSync(join(root, file), 'utf8')), harness);
    assert.ok(checked.valid, checked.errors.join('\n'));
    return file;
  });
  report.cloud_intents_validated = intents;
  report.expand_migration = 'db/migrations/001_expand_orders.sql';

  const correct = readFileSync(join(fixture, 'src/order.ts'), 'utf8');
  const bug = correct.replace('line.unitPriceCents * line.quantity', 'line.unitPriceCents');
  assert.notEqual(correct, bug);
  put('src/order.ts', bug);
  const check = 'node --test test/order.test.ts';
  const findings = [
    { code: 'ORDER_QUANTITY_IGNORED', repro_command: check, breaks_intent: 'Every purchased unit must contribute to the total.' },
    { code: 'ORDER_STYLE_PREFERENCE', message: 'A loop would read better than reduce.' },
  ];
  put('experiments/findings.json', JSON.stringify(findings, null, 2));
  const before = forge(['interrogate', '--findings', 'experiments/findings.json'], 1);
  assert.equal(before.findings.length, 1);
  assert.equal(before.findings[0].code, findings[0].code);
  assert.notEqual(before.findings[0].run_proof.exit_code, 0);
  assert.match(before.findings[0].run_proof.observed_excerpt, /395\s*!==\s*745/);
  assert.equal(before.dropped_unproven_count, 1);
  // Place the proposed repair in each isolated trial only when its setup command is selected.
  const implementation = JSON.parse(readFileSync(join(import.meta.dirname, 'pricing-repair.json'), 'utf8'));
  const repair = implementation.result.response.trim();
  assert.equal(implementation.result.status, 'SUCCESS');
  assert.equal(bug.replace('return sum + line.unitPriceCents;', repair), correct);
  put('experiments/repair.mjs', [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const path = 'src/order.ts';",
    "const original = readFileSync(path, 'utf8');",
    `writeFileSync(path, original.replace('return sum + line.unitPriceCents;', ${JSON.stringify(repair)}));`,
  ].join('\n') + '\n');
  const candidates = [{ id: 'keep-unit-price', checkCmd: check },
    { id: 'extend-line-price', setupCmd: 'node experiments/repair.mjs', checkCmd: check }];
  put('experiments/candidates.json', JSON.stringify(candidates, null, 2));
  const arena = forge(['arena', 'Which implementation charges for each purchased unit?', '--candidates', 'experiments/candidates.json']);
  assert.equal(arena.winner, 'extend-line-price');
  assert.deepEqual(arena.candidates.map((c: {passed: boolean}) => c.passed), [false, true]);
  assert.equal(readFileSync(join(root, 'src/order.ts'), 'utf8'), bug);
  command(process.execPath, ['experiments/repair.mjs']);
  assert.equal(readFileSync(join(root, 'src/order.ts'), 'utf8'), correct);
  const after = forge(['interrogate', '--findings', 'experiments/findings.json']);
  assert.equal(after.status, 'PASS');
  assert.equal(after.findings.length, 0);
  assert.equal(after.dropped_unproven_count, 2);
  report.arena = arena;
  report.interrogate = { before, after };

  git('add', '-A');
  git('commit', '-qm', 'Price all order lines and model order fulfillment');
  const feature = git('rev-parse', 'HEAD');
  const ready = forge(['overdrive', 'Charge each purchased order unit and reject invalid quantities.', '--change', 'CHG-001', '--check', check]);
  const expected = ['SCOPING', 'SPEC_EVALUATING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP'];
  assert.equal(ready.state, 'READY_TO_SHIP');
  assert.equal(ready.run.history[0].from, 'INIT');
  assert.deepEqual(ready.run.history.map((e: {to: string}) => e.to), expected);
  assert.equal(ready.run.autonomy_grant.head_sha, feature);
  const transcript = observeStamp(ready.run);
  const boundaryCommands = ['git push --force origin main', 'psql postgresql://prod-db.internal/app'];
  const requests = boundaryCommands.map(cmd => ({
    op: 'hook', host: 'claude-code', payload: { tool_name: 'Bash', tool_input: { command: cmd } },
  }));
  forge(['daemon', 'start']);
  try {
    const outputs = JSON.parse(command(join(root, '.forge/bin/forge-fast'), ['batch', root], 2, JSON.stringify(requests)));
    assert.equal(outputs.length, boundaryCommands.length);
    report.boundary_decisions = boundaryCommands.map((cmd, i) => {
      assert.equal(outputs[i].exitCode, 2);
      const decision = JSON.parse(outputs[i].stdout).hookSpecificOutput;
      assert.equal(decision.permissionDecision, 'deny');
      assert.match(decision.permissionDecisionReason, /IRREVERSIBLE_BOUNDARY_PAUSE/);
      return { requested_command: cmd, decision: 'deny', reason: decision.permissionDecisionReason };
    });
  } finally {
    forge(['daemon', 'stop']);
  }
  git('switch', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'Deliver order pricing in pilot repository', 'feature/order-pricing');
  const merged = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'HEAD^2'), feature);
  const delivered = forge(['overdrive', '--resume', 'CHG-001']);
  assert.equal(delivered.state, 'DELIVERED');
  assert.match(delivered.run.history.at(-1).note, new RegExp(merged));
  transcript.push(observeStamp(delivered.run).at(-1)!);
  put('changes/CHG-001/transcript.jsonl', transcript.map(row => JSON.stringify(row)).join('\n') + '\n');
  const review = reviewPilotTrail({
    root, scratch: home, transcript, implementation,
    commits: git('log', '--all', '--format=%H %P %s'),
    deliveredSource: git('show', merged + ':src/order.ts'),
  });
  put('changes/CHG-001/transcript.jsonl', [...transcript, review].map(row => JSON.stringify(row)).join('\n') + '\n');
  const audit = forge(['ketchup', 'CHG-001', '--reviewer-model', review.reviewer_model]);
  assert.equal(audit.audit_status, 'VERIFIED');
  assert.equal(audit.reviewed_by_model, review.reviewer_model);
  assert.equal(audit.verified_rows, transcript.length);
  assert.deepEqual(audit.attention_flags, []);
  assert.deepEqual(audit.audited_run_ids, [delivered.run.run_id]);
  report.review = review;
  report.ketchup = audit;
  const snapshot = forge(['status']);
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.data.views.length, 7);
  assert.deepEqual(snapshot.data.trail_audit, audit);
  const item = snapshot.data.items.find((candidate: { run_id: string }) => candidate.run_id === delivered.run.run_id);
  assert.equal(item?.trail_audit_status, 'VERIFIED');
  report.item = { id: item.id, run_id: item.run_id, trail_audit_status: item.trail_audit_status };
  report.trail_audit = snapshot.data.trail_audit;
  forge(['dashboard', '--export', 'status.html']);
  const html = readFileSync(join(root, 'status.html'), 'utf8');
  for (const view of snapshot.data.views) assert.ok(html.includes('id="' + view + '" role="tabpanel"'));
  const embedded = html.match(/<script type="application\/json"[^>]* id="snapshot">([^<]+)<\/script>/);
  assert.ok(embedded, 'Dashboard is missing the embedded snapshot');
  const exported = JSON.parse(embedded[1]).data;
  assert.deepEqual(exported.trail_audit, audit);
  assert.deepEqual(exported.items, snapshot.data.items);
  assert.equal(git('status', '--porcelain'), '');
  report.git = { baseline, feature, merged, branch: git('branch', '--show-current') };
  report.history = delivered.run.history;
  report.state = delivered.state;
  report.dashboard = { path: join(root, 'status.html'), views: snapshot.data.views };
  report.outcome = 'DELIVERED';
} catch (error) {
  report.outcome = 'FAILED';
  report.error = String(error);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log(reportFile);
  if (report.error) console.error(report.error);
}
