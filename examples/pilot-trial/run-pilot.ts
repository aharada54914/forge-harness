import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { runSandboxedCommand } from '../../src/packs/support.ts';
import { parseYaml } from '../../src/packs/yaml.ts';
import { validateAgainstSchemaFile } from '../../src/pure/schema-validator.ts';
import { reviewPilotTrail } from './review-trail.ts';

const sourceHarness = fileURLToPath(new URL('../../', import.meta.url));
const fixture = join(import.meta.dirname, 'fixture');
const defaultTarget = '/tmp/forge-pilot-order-app';
const target = process.argv[2] ?? defaultTarget;
const reportFile = join(sourceHarness, 'reports', 'pilot-trial-report.json');
// Preserve only recognized pilot projects at the conventional destination.
let previousProject: string | undefined;
if (!process.argv[2] && lstatSync(defaultTarget, { throwIfNoEntry: false })) {
  assert.ok(lstatSync(defaultTarget).isDirectory(), 'Default pilot destination is not a directory');
  assert.ok(lstatSync(join(defaultTarget, '.git'), { throwIfNoEntry: false })?.isDirectory(), 'Unrecognized pilot checkout');
  if (!existsSync(join(defaultTarget,'.git/forge-order-pilot-v2')) || readFileSync(join(defaultTarget,'.git/forge-order-pilot-v2'),'utf8') !== realpathSync(defaultTarget)) {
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
  }
  previousProject = mkdtempSync(defaultTarget + '.previous-');
  renameSync(defaultTarget, previousProject);
  console.log('Previous pilot preserved at ' + previousProject);
}
mkdirSync(target, { mode: 0o700 });
const root = realpathSync(target);
// Generated hooks retain a path to their installation. Keep that private installation
// beside this pilot so the delivered checkout remains usable after profile cleanup.
const harness = mkdtempSync(root + '.runtime-');
const home = mkdtempSync(join(tmpdir(), 'forge-pilot-profile-'));
const profile = join(home, '.codex');
mkdirSync(profile, { mode: 0o700 });
const env = {
  PATH: process.env.PATH, HOME: home, CODEX_HOME: profile, LANG: 'C', NO_COLOR: '1',
  FORGE_SESSION_EVENTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Order pilot', GIT_AUTHOR_EMAIL: 'pilot@localhost',
  GIT_COMMITTER_NAME: 'Order pilot', GIT_COMMITTER_EMAIL: 'pilot@localhost',
};
const change = 'CHG-001';
const ledgerDir = join(root,'changes',change);
const transcriptFile = join(ledgerDir,'transcript.jsonl');
const observations: Array<{run_id:string; phase:string; decision:string; result:string; evidence:string}> = [];
const sessionFile = join(home,'pilot-session.jsonl');
let trustScope: string | undefined;
const steps: Array<{argv: string[]; status: number | null}> = [];
const report: Record<string, unknown> = { project: root, previous_project: previousProject, started_at: new Date().toISOString(), steps };
function command(exe: string, args: string[], expected = 0, input?: string) {
  const r = spawnSync(exe, args, { cwd: root, env: args.includes('--allow-model-cli') ? {...env, HOME: userInfo().homedir, CODEX_HOME: process.env.CODEX_HOME ?? join(userInfo().homedir,'.codex')} : env, encoding: 'utf8', input, timeout: args.includes('gate-calibration') || args.includes('eval') ? 600_000 : 90_000, maxBuffer: 4 << 20 });
  steps.push({ argv: [exe, ...args], status: r.status });
  appendFileSync(sessionFile, JSON.stringify({argv:[exe,...args], status:r.status, stdout:r.stdout, stderr:r.stderr}) + '\n');
  for (const line of (r.stderr ?? '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'forge.decision' && event.change_id === change) {
      observations.push(event);
      appendFileSync(transcriptFile, line + '\n');
    }
  }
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
function git(...args: string[]) { return command('git', args); }

try {
  // Calibration binds the installation to its Git revision and actual working bytes.
  command('git',['clone','--quiet','--no-local','--no-checkout','--',sourceHarness,harness]);
  for (const name of ['bin','src','schemas','skills','agents','native','node_modules','package-lock.json','tests/mutations','examples/pilot-trial/codex-profile.ts','forge-manifest.json','package.json','.mutations']) {
    cpSync(join(sourceHarness,name), join(harness,name), {recursive:true,verbatimSymlinks:true});
  }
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
  put('.git/forge-order-pilot-v2',root);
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
  const {registerPilotHook} = await import(join(harness,'examples/pilot-trial/codex-profile.ts'));
  report.codex_trusted_hook = await registerPilotHook(root, profile, env);
  const doctor = forge(['doctor', '--isolation-preflight']);
  assert.equal(doctor.ok,true);
  assert.equal(doctor.activeHookLauncher,'native-c');
  report.activeHookLauncher = doctor.activeHookLauncher;
  git('add', '-A');
  git('commit', '-qm', 'Initialize order workspace with four Forge adapters');

  cpSync(fixture, root, { recursive: true });

  const trustProjects = join(userInfo().homedir,'.config','forge','domain-trust','projects');
  mkdirSync(trustProjects,{recursive:true,mode:0o700});
  assert.equal(realpathSync(trustProjects), trustProjects);
  const scoped = join(trustProjects,sha256Hex(root));
  mkdirSync(scoped,{mode:0o700});
  trustScope = scoped;
  assert.equal(forge(['domain', 'validate']).status, 'PASS');
  for (const role of ['domain-reviewer-a','domain-reviewer-b']) {
    const reviewer = await runSandboxedCommand([process.execPath,join(import.meta.dirname,'domain-review.ts'),role], {
      cwd:root, readOnlyWorktree:true, requireOsSandbox:true, allowedReadDirs:[sourceHarness], denyWriteDirs:[root],
    });
    assert.equal(reviewer.exitCode,0,reviewer.stderr);
    const attestation = JSON.parse(reviewer.stdout);
    writeFileSync(join(scoped,role+'.pem'),attestation.publicKey,{flag:'wx',mode:0o600});
    put('domain/reviews/'+role+'.json',JSON.stringify(attestation.receipt));
  }
  assert.equal(forge(['domain','review']).diagnostic.status,'PASS');
  const statechart = forge(['domain', 'statechart', 'domain/Order.tla', '--mutations', 'domain/Order.mutations', '--name', 'order']);
  assert.equal(statechart.gateCalibrationVerified, true);
  assert.equal(statechart.mutants.length, 3);
  assert.ok(statechart.mutants.every((m: {status: string}) => m.status === 'KILLED'));
  const lock = forge(['domain','lock','--overdrive']);
  assert.equal(lock.status,'Verified-Locked');
  report.domain = { tier: 'full', lock:lock.status, checker: statechart.checker, verdict: statechart.verdict, mutants: statechart.mutants };
  const intents = ['aws', 'azure'].map(provider => {
    const file = 'infra/' + provider + '/orders/cloud-intent.yaml';
    const checked = validateAgainstSchemaFile('cloud-intent.schema.json', parseYaml(readFileSync(join(root, file), 'utf8')), harness);
    assert.ok(checked.valid, checked.errors.join('\n'));
    return file;
  });
  // These examples describe possible deployments. The trial changes only local order pricing.
  mkdirSync(join(root,'examples'), {recursive:true});
  renameSync(join(root,'infra'),join(root,'examples','infra'));
  report.cloud_intent_examples_schema_checked = intents.map(file => 'examples/' + file);
  report.expand_migration = 'db/migrations/001_expand_orders.sql';

  const bug = readFileSync(join(root,'src/order.ts'),'utf8');
  const check = 'node --test test/order.test.ts';
  const findings = [
    { code: 'ORDER_QUANTITY_IGNORED', repro_command: check, breaks_intent: 'Every purchased unit must contribute to the total.' },
    { code: 'ORDER_STYLE_PREFERENCE', message: 'A loop would read better than reduce.' },
  ];
  put('experiments/findings.json', JSON.stringify(findings, null, 2));
  const pricingSpec = 'experiments/pricing-spec.json';
  put('experiments/change-request.json', JSON.stringify({
    living_spec_refs: [{layer:'system-spec', path:pricingSpec, baseline_sha256:sha256Hex(readFileSync(join(root,pricingSpec)))}],
    blast_radius: {affected_contexts:['ordering'],affected_layers:['app','tests'],breaking_change:false,stale_artifacts:[]},
  }));
  git('add','-A');
  git('commit','-qm','Capture order model and failing quantity baseline');
  const baseline = git('rev-parse','HEAD');
  git('switch','-qc','feature/order-pricing');
  const goal = 'Charge each purchased order unit and reject invalid quantities.';
  const start = forge(['overdrive',goal,'--change',change,'--change-request','experiments/change-request.json','--risk-tier','tier-2','--check',check],2);
  assert.equal(start.code,'GATE_EVIDENCE_REQUIRED');
  const source = JSON.parse(readFileSync(join(import.meta.dirname,'pricing-repair.json'),'utf8'));
  const authorDir = join(home,'author');
  mkdirSync(authorDir, {mode:0o555});
  type Author = {cli:'claude'|'agy'; model:string; family:'anthropic'|'google'};
  function authorRepair(authors: Author[]) {
    const attempts: {model:string; outcome:string}[] = [];
    report.author_attempts = attempts;
    for (const provider of authors) {
      const claude = provider.cli === 'claude';
      const args = claude
        ? ['-p','--model',provider.model,'--effort','high','--tools','','--setting-sources','user','--no-session-persistence','--output-format','json',source.prompt]
        : ['--sandbox','--disable-slash-commands','--model',provider.model,'--print-timeout','120s','--output-format','json','--print',source.prompt];
      const author = spawnSync(claude ? join(userInfo().homedir,'.local/bin/claude') : 'agy',args,
        {cwd:authorDir,encoding:'utf8',timeout:135000,maxBuffer:1<<20});
      const entries = readdirSync(authorDir);
      assert.deepEqual(entries, [], 'The author must leave its workspace empty');

      let receipt;
      try { receipt = JSON.parse(author.stdout); } catch { /* errors may be plain text */ }
      if (author.error || author.status !== 0 || !receipt ||
          (claude ? receipt.is_error || receipt.subtype !== 'success' : receipt.status !== 'SUCCESS')) {
        const quota = /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota|credits? balance|hit your .*limit|usage limit/i.test(author.stderr + author.stdout);
        attempts.push({model:provider.model,outcome:quota ? 'quota' : 'error'});
        continue;
      }
      const response = claude ? receipt.result : receipt.response;
      const session = claude ? receipt.session_id : receipt.conversation_id;
      assert.ok(typeof session === 'string' && session.length > 0);
      assert.equal(typeof response,'string');
      attempts.push({model:provider.model,outcome:'success'});
      report.author = {model:provider.model,family:provider.family,session,workspace_entries:entries};
      return {implementation_model:provider.model,family:provider.family,receipt:author.stdout,result:{conversation_id:session,response}};
    }
    throw new Error('No configured author provider returned a successful session');
  }
  const {receipt: authorReceipt, ...implementation} = authorRepair(source.authors);
  const repair = implementation.result.response.trim();
  function evaluate(phase: string) {
    const result = forge(['eval', '--phase', phase, '--change', change, '--author-model', implementation.implementation_model,
      '--allow-model-cli', ...['experiments/pricing-spec.json', 'src/order.ts', 'test/order.test.ts'].flatMap(file => ['--review-file', file])]);
    assert.ok(['anthropic','google'].includes(result.author_model_family));
    assert.equal(result.author_model_family, implementation.family);
    assert.equal(result.independence, 'INDEPENDENT');
    assert.equal(new Set(result.evaluators.map((row: {evaluator_id:string}) => row.evaluator_id)).size, 2);
    for (const row of result.evaluators) {
      assert.equal(row.model_family, 'openai');
      assert.equal(row.model_id, 'gpt-6.2-sol');
      assert.equal(row.digest_before, row.digest_after);
    }
    return result;
  }
  report.spec_review = evaluate('spec');
  const implementing = forge(['overdrive','--resume',change]);
  assert.equal(implementing.state,'IMPLEMENTING');
  put('changes/'+change+'/author-session.json',authorReceipt);
  assert.match(repair, /^return (?:sum|line\.unitPriceCents|line\.quantity|[ *+()])+;$/, 'Expected only the pricing return statement');
  const proposed = bug.replace('return sum + line.unitPriceCents;',repair);
  assert.notEqual(proposed,bug);
  put('experiments/repair.mjs', [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const path = 'src/order.ts';",
    "const original = readFileSync(path, 'utf8');",
    `writeFileSync(path, original.replace('return sum + line.unitPriceCents;', ${JSON.stringify(repair)}));`,
  ].join('\n') + '\n');
  const candidates = [{ id: 'keep-unit-price', checkCmd: check },
    { id: 'extend-line-price', setupCmd: 'node experiments/repair.mjs', checkCmd: check }];
  put('experiments/candidates.json', JSON.stringify(candidates, null, 2));
  const arena = forge(['arena', 'Which implementation charges for each purchased unit?', '--candidates', 'experiments/candidates.json','--change',change]);
  assert.equal(arena.winner, 'extend-line-price');
  assert.deepEqual(arena.candidates.map((c: {passed: boolean}) => c.passed), [false, true]);
  assert.equal(readFileSync(join(root, 'src/order.ts'), 'utf8'), bug);
  const before = forge(['interrogate','--change',change,'--findings','experiments/findings.json'],1);
  assert.equal(before.findings.length,1);
  assert.equal(before.findings[0].code,findings[0].code);
  assert.equal(before.findings[0].blocking,true);
  assert.notEqual(before.findings[0].run_proof.exit_code,0);
  assert.match(before.findings[0].run_proof.observed_excerpt,/395\s*!==\s*745/);
  assert.equal(before.dropped_unproven_count,1);
  assert.equal(readFileSync(join(root,'src/order.ts'),'utf8'),bug);
  command(process.execPath, ['experiments/repair.mjs']);
  assert.equal(readFileSync(join(root, 'src/order.ts'), 'utf8'), proposed);
  for (const file of ['experiments/repair.mjs','experiments/candidates.json']) rmSync(join(root,file));
  git('add','-A');
  git('commit','-qm','Charge for all purchased units');
  const feature = git('rev-parse','HEAD');
  assert.equal(forge(['overdrive','--resume',change],2).state,'BLOCKED');
  assert.equal(forge(['unblock',change,'--reverify']).state,'SELF_CHECKING');
  const calibration = forge(['gate-calibration']);
  assert.deepEqual(calibration.gates.map((g: {gate_id:string}) => g.gate_id), ['order-pricing']);
  assert.equal(calibration.killed, 2);
  assert.equal(calibration.total_valid_mutants, calibration.killed);
  report.calibration = calibration;
  const verify = forge(['verify','--change',change]);
  assert.equal(verify.gate_calibration_verified,true);
  assert.equal(verify.gate_calibration_sha256, sha256Hex(readFileSync(join(root,'.forge/evidence/gate-calibration.json'))));
  report.verify = verify;
  assert.equal(forge(['overdrive','--resume',change],2).code,'GATE_EVIDENCE_REQUIRED');
  const gate = evaluate('gate');
  assert.equal(gate.evaluators.length,2);
  for (const evaluator of gate.evaluators) {
    assert.equal(evaluator.digest_before,evaluator.digest_after);
    assert.deepEqual(Object.values(evaluator.perspectives),Array(5).fill('PASS'));
  }
  report.gate_review = gate;
  const after = forge(['interrogate','--change',change,'--findings','experiments/findings.json']);
  assert.equal(after.findings.length,0);
  assert.equal(after.dropped_unproven_count,2);
  report.arena = arena;
  report.interrogate = {before,after};
  const prepared = forge(['reconcile', change, '--prepare']);
  assert.equal(prepared.receipt.head_sha, feature);
  assert.equal(prepared.receipt.spec_baseline_sha256, verify.spec_baseline_sha256);
  report.reconcile_prepare = prepared;
  const ready = forge(['overdrive','--resume',change]);
  assert.equal(ready.state,'READY_TO_SHIP');
  assert.equal(ready.run.autonomy_grant.head_sha,feature);
  const boundary = forge(['overdrive','--resume',change,'--irreversible'],2);
  assert.equal(boundary.reason ?? boundary.code,'IRREVERSIBLE_BOUNDARY_PAUSE');
  assert.equal(boundary.state,'READY_TO_SHIP');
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
  function audited(stage:string) {
    cpSync(sessionFile,join(ledgerDir,'session-'+stage+'.jsonl'));
    const review = reviewPilotTrail({root,scratch:home,stage,transcript:observations,implementation,
      commits:git('log','--all','--format=%H %P %s'),deliveredSource:git('show','HEAD:src/order.ts')});
    appendFileSync(transcriptFile,JSON.stringify(review)+'\n');
    const audit = forge(['ketchup',change,'--reviewer-model',review.reviewer_model]);
    assert.equal(audit.audit_status,'VERIFIED',JSON.stringify(audit.attention_flags));
    assert.equal(audit.verified_rows,observations.length);
    assert.deepEqual(audit.attention_flags,[]);
    return {review,audit};
  }
  report.pre_delivery = audited('ready');
  git('switch','-q','main');
  git('merge','--no-ff','-qm','Deliver order pricing in pilot repository','feature/order-pricing');
  const merged = git('rev-parse','HEAD');
  const parents = git('show','-s','--format=%P',merged).split(' ');
  assert.deepEqual(parents, [baseline, feature]);
  const delivered = forge(['overdrive','--resume',change,'--merged-sha',merged,'--target-branch','main']);
  assert.equal(delivered.state,'DELIVERED');
  const {review,audit} = audited('delivered');
  assert.equal(audit.verified_rows,10);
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
  report.git = { baseline, feature, merged, parents, branch: git('branch', '--show-current') };
  report.history = delivered.run.history;
  report.state = delivered.state;
  report.dashboard = { path: join(root, 'status.html'), views: snapshot.data.views };
  report.outcome = 'DELIVERED';
} catch (error) {
  report.outcome = 'FAILED';
  report.error = String(error);
  process.exitCode = 1;
} finally {
  if (trustScope) rmSync(trustScope,{recursive:true,force:true});
  if (existsSync(ledgerDir) && existsSync(sessionFile)) cpSync(sessionFile,join(ledgerDir,'session.jsonl'));
  rmSync(home, { recursive: true, force: true });
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log(reportFile);
  if (report.error) console.error(report.error);
}
