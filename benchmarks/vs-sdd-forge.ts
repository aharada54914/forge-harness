// Run with node benchmarks/vs-sdd-forge.ts. The native build happens before measurement.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { handleDaemonRequest } from '../src/cli.ts';
import { specSnapshot } from '../src/overdrive/spec-snapshot.ts';
import { inVerificationCopy } from '../src/ledger/quality-evidence.ts';
import { worktreeFingerprint } from '../src/ledger/worktree-digest.ts';
import { verifyGateCalibration } from '../src/ledger/gate-calibration.ts';
import { runSandboxedCommand } from '../src/packs/support.ts';
import { jcsSha256 } from '../src/pure/jcs.ts';

const harness = path.resolve(import.meta.dirname, '..');
const sdd = path.resolve(process.env.SDD_FORGE_ROOT ?? path.join(harness, '../sdd-forge'));
const scripts = path.join(sdd, 'plugins/sdd-quality-loop/scripts/v2');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-comparison-')));
let project = '';
let sddProject = '';
const cache = path.join(temp, 'node-cache');
const fast = path.join(harness, '.forge/bin/forge-fast');
const cli = path.join(harness, 'bin/forge.mjs');
const env = { ...process.env, NODE_COMPILE_CACHE: cache, NODE_COMPILE_CACHE_PORTABLE: '1' };
for (const k of ['NODE_DISABLE_COMPILE_CACHE', 'PAYLOAD']) delete (env as NodeJS.ProcessEnv)[k];
const rounds = 7;
const feature = 'orders';
const task = 'T-001';
const realTest = 'node tests/check-order.test.mjs';
const probe = 'sh tests/probe.sh';
let appTest = realTest;
let revision = 0;
let expectCached = false;
const expectedOutput = () => appTest === realTest ? 'revision ' + revision + '\n' : '';
const req = 'specs/orders/requirements.md';
const id = 'CHG-001';
const ops = ['sync', 'doctor', 'hook', 'gate'] as const;
type Op = typeof ops[number];
type Side = 'sdd' | 'forge';
type Call = { timeout?: number; file: string; args: readonly string[]; input?: string; cwd?: string };
type Sample = Record<Op | 'hook25' | 'cycle' | 'wall', number>;
const claim = 'Median six-obligation speedups on the Orders fixture: >=100x for incremental QA reusing content-verified test evidence, >=40x for uncached sandboxed batches, >=14x for separate clients and >=14x after an unstaged edit.';
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
function put(relative: string, data: string) {
  const file = path.join(project, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function launch(c: Call, vars: NodeJS.ProcessEnv = env, cwd = c.cwd ?? project) {
  const start = performance.now();
  const proc = spawnSync(c.file, c.args, {
    cwd, env: vars, input: c.input ?? '', encoding: 'utf8', timeout: c.timeout ?? 30000, maxBuffer: 16 * 1024 * 1024,
  });
  const ms = performance.now() - start;
  if (proc.error || proc.signal || proc.status === null) throw new Error('Process failed: ' + JSON.stringify([c.file, c.args, proc.error?.message, proc.signal]));
  return { ms, stdout: proc.stdout, stderr: proc.stderr, status: proc.status };
}
function ok(c: Call, vars = env) {
  const r = launch(c, vars);
  assert.equal(r.status, 0, [c.file, ...c.args, r.stderr, r.stdout].join(' ').slice(-4000));
  return r.stdout;
}
const baseline = (name: string, args: string[], root = sddProject) => ({file: process.execPath, cwd: root, args: [path.join(scripts, name + '.mjs'), '--root', root, ...args]});
const node = (...args: string[]) => ({file: process.execPath, args: [cli, ...args, '--json']});
const rpc = (op: string) => ({file: fast, args: ['rpc', op, project]});
const readHook = {toolCall: {name: 'read_file', args: {path: 'src/order.mjs'}}};
const writeHook = {toolCall: {name: 'replace_file_content', args: {TargetFile: 'src/order.mjs', TargetContent: 'quantity * 2', ReplacementContent: 'quantity + quantity'}}};
const hooks = Array.from({length: 25}, (_, i) => i % 5 === 4 ? writeHook : readHook);
const input = JSON.stringify(readHook);
const batchOps = [
  {op:'spec-baseline'}, {op:'spec-drift'},
  {op: 'sync-check'}, {op: 'doctor'},
  ...hooks.map(payload => ({op: 'hook', host: 'antigravity', payload})),
  {op: 'verify'},
];

function command(side: Side, op: Op): Call {
  if (side === 'sdd') {
    if (op === 'sync') return {file: process.execPath, cwd: sddProject, args: [path.join(sdd, 'scripts/sync-ssot.mjs'), '--root', sddProject, '--target','manifests','--check', '--json']};
    if (op === 'doctor') return baseline('sdd-doctor', ['--json']);
    if (op === 'gate') return baseline('run-sdd-gate', ['--feature', feature, '--task', task, '--changed-files', 'src/order.mjs', '--cmd', 'acceptance=' + appTest]);
    return {...baseline('sdd-soft-guard', ['--emit', 'antigravity']), input};
  }
  if (op === 'hook') return {file: fast, args: ['hook', '--host', 'antigravity', project], input};
  if (op === 'gate' && appTest === probe) {
    return {file:fast,args:['rpc','verify',project,JSON.stringify({args:['--force']})]};
  }
  return rpc(op === 'sync' ? 'sync-check' : op === 'gate' ? 'verify' : 'doctor');
}

const observed = new Set<string>();
let checked = 0;
function inspect(side: Side, op: Op, stdout: string) {
  const v = JSON.parse(stdout);
  if (op === 'hook') return assert.equal(v.decision, 'allow');
  if (side === 'sdd') {
    if (op === 'sync') return assert.deepEqual(v, {exitCode: 0, target: 'manifests', check: true, fatals: [], violations: [], updated: []});
    if (op === 'doctor') {
      assert.equal(v.status, 'CLEAN');
      assert.equal(v.summary.ng, 0);
      assert.equal(v.root, sddProject);
      assert.ok(v.runtime.compileCache.fileCount > 0);
      return;
    }
    assert.equal(v.verdict, 'PASS');
    assert.equal(v.checks.specDrift.status, 'CLEAN');
    assert.equal(v.checks.specDrift.skipped, false);
    assert.equal(v.checks.taskPrecondition.taskId, task);
    assert.deepEqual(v.checks.placeholders.scannedFiles, ['src/order.mjs']);
    assert.ok(v.coverage.sensorsChecked && v.coverage.specDriftChecked);
    assert.equal(v.coverage.commandsRun, 1);
    assert.equal(v.checks.commands[0].passed, true);
    assert.equal(v.checks.commands[0].command,appTest);
    assert.equal(v.checks.commands[0].stdout.trim(),expectedOutput().trim());
    assert.ok(!observed.has(v.runId));
    assert.equal(json(v.outputPath).runId, v.runId);
    observed.add(v.runId);
    return;
  }
  if (op === 'sync') {
    assert.equal(v.ok, true);
    assert.deepEqual(v.driftedFiles, []);
    assert.deepEqual(v.writtenFiles, []);
    return;
  }
  assert.equal(v.status, 'PASS');
  assert.equal(v.exitCode, 0);
  if (op === 'doctor') {
    assert.equal(v.project, project);
    assert.equal(v.node, process.version);
    assert.deepEqual(v.manifest_errors, []);
    return;
  }
  assert.equal(v.gate_calibration_verified, true);
  assert.equal(v.cached_test_execution,expectCached);
  assert.equal(v.checks.find((row: {name:string}) => row.name === 'test').detail.stdout_sha256,jcsSha256(expectedOutput()));
  const persisted = json(path.join(project, 'changes', id, 'evidence', 'verify.json'));
  assert.equal(persisted.status, 'PASS');
  assert.ok(persisted.checks.some((row: {name: string; exitCode: number; detail: {command?: string; exit_code?: number}}) =>
    row.name === 'test' && row.exitCode === 0 && row.detail.command === appTest && row.detail.exit_code === 0));
  assert.equal(persisted.evidence_sha256, v.evidence_sha256);
  const {evidence_sha256, ...body} = persisted;
  assert.equal(jcsSha256(body), evidence_sha256);
  for (const field of ['worktree_digest','evidence_sha256']) assert.match(persisted[field], /^[0-9a-f]{64}$/);
  assert.match(persisted.head_sha, /^[0-9a-f]{40}$/);
}
function timed(side: Side, op: Op, vars = env, hookInput?: string) {
  const c = command(side, op);
  if (hookInput !== undefined) c.input = hookInput;
  const r = launch(c, vars);
  assert.equal(r.status, 0, [side, op, r.stderr, r.stdout].join(' ').slice(-2500));
  inspect(side, op, r.stdout);
  checked++;
  return r.ms;
}
function cycle(side: 'sdd' | 'forge'): Sample {
  const start = performance.now();
  const sync = timed(side, 'sync'), doctor = timed(side, 'doctor');
  const hookTimes = hooks.map(payload => timed(side, 'hook', env, JSON.stringify(payload)));
  const gate = timed(side, 'gate');
  const hook25 = hookTimes.reduce((a,b) => a + b, 0);
  return {sync, doctor, hook: hookTimes[0], hook25, gate, cycle: sync + doctor + hook25 + gate, wall: performance.now() - start};
}
function batchCycle() {
  const start = performance.now();
  const requests = batchOps.map(entry => entry.op === 'verify' && appTest === probe ? {...entry, force:true} : entry);
  const r = launch({file:fast,args:['batch',project],input:JSON.stringify(requests)});
  assert.equal(r.status, 0, r.stderr);
  const verdicts = JSON.parse(r.stdout);
  assert.ok(Array.isArray(verdicts));
  assert.equal(verdicts.length, batchOps.length);
  for (const [index, request] of batchOps.entries()) {
    const verdict: {exitCode:number; stderr:string; stdout:string} = verdicts[index];
    assert.equal(verdict.exitCode, 0, verdict.stderr);
    assert.equal(verdict.stderr, '');
    if (request.op === 'spec-baseline' || request.op === 'spec-drift') {
      assert.equal(JSON.parse(verdict.stdout).status,request.op === 'spec-baseline' ? 'RECORDED' : 'CLEAN');
      continue;
    }
    const op = request.op === 'sync-check' ? 'sync' : request.op === 'verify' ? 'gate' : request.op;
    assert.ok(op === 'sync' || op === 'gate' || op === 'doctor' || op === 'hook');
    inspect('forge', op, verdict.stdout);
    checked++;
  }
  return {cycle: r.ms, wall: performance.now() - start};
}

const specFiles = ['design.md','requirements.md','tasks.md'].map(name => 'specs/' + feature + '/' + name);

const {writeSpecBaseline} = await import(path.join(scripts,'record-spec-baseline.mjs'));
const {checkSpecDrift} = await import(path.join(scripts,'check-spec-drift.mjs'));

function functionalCycle(side: 'sdd' | 'forge', batched: boolean) {
  const root = side === 'sdd' ? sddProject : project;
  const snapshot = path.join(root, side === 'sdd' ? 'specs/orders/.spec-baseline.json' : '.forge/evidence/spec-baseline.json');
  fs.rmSync(snapshot, {force:true});
  const start = performance.now();
  if (side === 'forge' && batched) batchCycle();
  else {
    const opts = {feature,projectRoot:root};
    const recorded = side === 'sdd' ? writeSpecBaseline(opts) : specSnapshot(root,false);
    assert.equal(recorded.status,'RECORDED');
    const drift = side === 'sdd' ? checkSpecDrift(opts) : specSnapshot(root,true);
    assert.equal(drift.status,'CLEAN');
    cycle(side);
  }
  const stored = json(snapshot);
  assert.deepEqual(Object.keys(stored.files).sort(),specFiles);
  for (const file of specFiles) assert.equal(side === 'sdd' ? stored.files[file].rawSha256 : stored.files[file],hashAbsolute(path.join(root,file)));
  return performance.now() - start;
}

function alternate(round: number, sddRun: () => void, forgeRun: () => void) {
  for (const run of round % 2 === 0 ? [sddRun,forgeRun] : [forgeRun,sddRun]) run();
}

function validateReuseControls() {
  const receiptPath = path.join(project,'changes',id,'evidence/verify.json');
  const verify = (cached: boolean, ...args: string[]) => {
    const receipt = JSON.parse(ok(node('verify',...args)));
    assert.equal(receipt.status,'PASS');
    assert.equal(receipt.cached_test_execution,cached);
    assert.equal(receipt.worktree_digest,worktreeFingerprint(project).digest);
  };
  verify(true);
  verify(false,'--force');
  const receipt = json(receiptPath);
  fs.writeFileSync(receiptPath,JSON.stringify({...receipt,worktree_digest:'0'.repeat(64)}));
  verify(false);
  for (const file of ['tests/check-order.test.mjs',req,'.forge/evidence/gate-calibration.json']) {
    const name = path.join(project,file), original = fs.readFileSync(name);
    try {
      fs.appendFileSync(name,' ');
      if (file !== '.forge/evidence/gate-calibration.json') {
        const stale = launch(node('verify'));
        assert.equal(stale.status,2,stale.stdout);
        assert.equal(JSON.parse(stale.stdout).failed_gate_id,'gate-calibration');
      } else {
        verify(false);
        verify(true);
      }
    } finally { fs.writeFileSync(name,original); }
    verify(false);
  }
}

function spawnFloorCycle() {
  const times = Array.from({length: 28}, () => {
    const r = launch({file: '/usr/bin/true', args: []});
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
    return r.ms;
  });
  return times.reduce((total, ms) => total + ms, 0);
}

function summarize(v: number[]) {
  assert.ok(v.length);
  const sorted = [...v].sort((a,b) => a-b);
  return {median_ms: sorted[Math.floor(sorted.length / 2)], min_ms: sorted[0], max_ms: sorted.at(-1)};
}
function sourceFor(n: number) { return "export {lineCents} from './pricing.mjs';\nexport const revision = "+n+';\n'; }

function prepare() {
  fs.mkdirSync(project);
  put('.gitignore', '.forge/run/\n.forge/cache/\n.forge/evidence/\nchanges/\nspecs/**/.spec-baseline.json\n');
  put(req, '# Orders\n\n- AC-001: Double the quantity.\n');
  put('specs/orders/design.md', '# Orders\n\nCompute quantity times two.\n');
  put('specs/orders/tasks.md', '# Orders\n\n## T-001 Calculate fees\nApproval: Approved\nStatus: Implementation Complete\nRisk: standard\n\n### Scope\n- src/order.mjs\n\n### Done When\n- AC-001 passes.\n');
  put('sdd/guardrails.yaml', fs.readFileSync(path.join(sdd, 'sdd/guardrails.example.yaml'), 'utf8'));
  put('src/order.mjs', sourceFor(0));
  // The gate is calibrated against this fixture's own stable pricing module, not the Harness's catalog.
  put('src/pricing.mjs', "export function lineCents(unitCents, quantity) {\n  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new RangeError('Invalid quantity');\n  return unitCents * quantity;\n}\n");
  put('tests/check-order.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import {lineCents,revision} from '../src/order.mjs';",
    "const prices = () => assert.equal(lineCents(7,2),14,'prices every unit');",
    "const rejects = () => assert.throws(() => lineCents(250,0),RangeError);",
    "if (process.env.NODE_TEST_CONTEXT) {",
    "  const {test} = await import('node:test');",
    "  test('prices every unit',prices);",
    "  test('rejects empty lines',rejects);",
    "} else { prices(); rejects(); console.log('revision ' + revision); }",
  ].join('\n')+'\n');
  put('src/probe.sh', 'probe_status=0\n');
  put('tests/probe.sh', '. ./src/probe.sh\nif [ "$probe_status" != 0 ]; then echo "probe status failed"; exit 1; fi\n');
  put('.mutations', [
    {id:'rejected-probe',gate_id:'process-exit',check_command:probe,path:'src/probe.sh',find:'probe_status=0',replace:'probe_status=1',
      test:'tests/probe.sh',title:'probe status',failure_marker:'probe status failed',expected:'KILLED'},
    {id:'add-instead-of-multiply',check_command:realTest,failure_marker:'AssertionError [ERR_ASSERTION]: prices every unit',path:'src/pricing.mjs',find:'unitCents * quantity',replace:'unitCents + quantity',test:'tests/check-order.test.mjs',title:'prices every unit',expected:'KILLED',gate_id:'pricing'},
    {id:'accept-empty-line',path:'src/pricing.mjs',find:'quantity < 1',replace:'quantity < 0',test:'tests/check-order.test.mjs',title:'rejects empty lines',expected:'KILLED',gate_id:'pricing'},
    {id:'pricing-syntax-control',path:'src/pricing.mjs',find:"throw new RangeError('Invalid quantity');",replace:"throw new RangeError('Invalid quantity';",test:'tests/check-order.test.mjs',title:'rejects empty lines',expected:'INVALID_MUTANT',gate_id:'pricing'},
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const git = (...args: string[]) => ok({file: 'git', args: ['-c','core.hooksPath=/dev/null', ...args]}).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c','user.name=Benchmark','-c','user.email=benchmark@localhost','-c','commit.gpgSign=false','commit','-qm','Orders fixture');
  assert.equal(JSON.parse(ok(baseline('record-spec-baseline',['--feature',feature], project))).status,'RECORDED');
  put('contracts/release-manifest.json', JSON.stringify({version: '1.0.0'}));
  put('plugins/orders/plugin.manifest.json', JSON.stringify({name: 'orders', description: 'Orders fixture'}));
  const sddManifest = {file:process.execPath,args:[path.join(sdd,'scripts/sync-ssot.mjs'),'--root',project,'--target','manifests','--json']};
  assert.equal(JSON.parse(ok(sddManifest)).exitCode, 0);
  const synced = JSON.parse(ok(node('manifest','sync')));
  assert.ok(synced.ok && synced.writtenFiles.length > 0);
  git('add', '.');
  git('-c','user.name=Benchmark','-c','user.email=benchmark@localhost','-c','commit.gpgSign=false','commit','-qm','Generated host manifests');
  ok(node('change','Double the order quantity','--kind','feature','--check',appTest));
  const calibration = JSON.parse(ok({...node('gate-calibration'),timeout:240000}));
  assert.equal(calibration.killed,calibration.total_valid_mutants);
  assert.ok(verifyGateCalibration(project, harness), 'fixture gate calibration did not verify');
  // Clone after both products' fixtures exist; SDD's telemetry cannot dirty Forge's watched tree.
  fs.cpSync(project, sddProject, {recursive:true});
  const inventory = (root: string) => fs.readdirSync(root, {recursive:true,withFileTypes:true})
    .filter(f => f.isFile()).map(f => {
      const file = path.join(f.parentPath,f.name);
      return [path.relative(root,file),hashAbsolute(file)];
    }).sort((a,b) => a[0].localeCompare(b[0]));
  const before = inventory(project);
  assert.deepEqual(before,inventory(sddProject),'initial fixture bytes diverged');
  const runtimeFiles = ['src','bin','schemas','agents','skills','native'].flatMap(sub =>
    inventory(path.join(harness,sub)).map(([file,hash]) => [sub + '/' + file,hash]));
  runtimeFiles.push(...['forge-manifest.json','package.json'].map(file => [file,hashAbsolute(path.join(harness,file))]));
  return {identical_initial_files:before.length, runtime_input_sha256:sha(JSON.stringify(runtimeFiles)),
    benchmark_sha256:hashAbsolute(import.meta.filename), policy_fixtures_sha256:hashAbsolute(path.join(harness,'tests/adversarial/cases.ts')),
    tracked_app_files: git('ls-files').split('\n').length, forge_generated_files: synced.writtenFiles.length,
    sdd_sha: ok({file:'git', args:['-C', sdd, 'rev-parse', 'HEAD']}).trim(), native_sha256: hashAbsolute(fast)};
}
function hashAbsolute(file: string) { return sha(fs.readFileSync(file)); }

function daemon() { return JSON.parse(ok(rpc('daemon-status'))); }
function hostLoad() {
  const command = process.platform === 'darwin' ? ['-Aro','pcpu,comm'] : ['-eo','pcpu,comm','--sort=-pcpu'];
  const top = ok({file:'ps',args:command,cwd:harness}).split('\n').slice(1,7).map(line => {
    const match = /^\s*([\d.]+)\s+(.*)$/.exec(line);
    return match ? {cpu_pct: Number(match[1]), program: path.basename(match[2])} : null;
  });
  return {uptime: ok({file:'uptime',args:[],cwd:harness}).trim(), load: os.loadavg(), cores: os.availableParallelism(), top};
}
async function profile() {
  // Separate from headline runs. These controls estimate process-start cost on this machine.
  const noop: number[] = [], nodeNoop: number[] = [], ping: number[] = [], directAcceptance: number[] = [];
  const isolatedAcceptance: number[] = [], isolatedTrue: number[] = [];
  const verificationSandbox = {cwd:project,requireOsSandbox:true,isolatedInputs:true,readOnlyWorktree:process.platform === 'darwin'};
  for (let i = 0; i < rounds; i++) {
    const trueStart = performance.now();
    const liveTrue = await runSandboxedCommand(['/usr/bin/true'], verificationSandbox);
    isolatedTrue.push(performance.now() - trueStart);
    assert.equal(liveTrue.exitCode, 0, liveTrue.stderr);
    const startedAt = performance.now();
    const acceptance = await runSandboxedCommand(['node','tests/check-order.test.mjs'],verificationSandbox);
    isolatedAcceptance.push(performance.now() - startedAt);
    assert.equal(acceptance.exitCode,0,acceptance.stderr);
    for (const [cmd, list, expected] of [
      [{file: '/usr/bin/true', args: []}, noop, ''],
      [{file:process.execPath, args:['-e','process.stdout.write("ready")']},nodeNoop,'ready'],
      [rpc('ping'),ping,'pong\n'],
      [{file:process.execPath, args:['tests/check-order.test.mjs']},directAcceptance,'revision 0\n'],
    ] as const) {
      const r = launch(cmd); assert.equal(r.status,0); assert.equal(r.stdout,expected); list.push(r.ms);
    }
  }
  const c = command('sdd','hook');
  const prof = launch({...c,args:['--cpu-prof','--cpu-prof-interval=100','--cpu-prof-dir='+temp,...c.args]});
  assert.equal(prof.status, 0); inspect('sdd','hook',prof.stdout);
  const file = fs.readdirSync(temp).find(f => f.endsWith('.cpuprofile'));
  assert.ok(file);
  const samples = json(path.join(temp,file)).nodes as {hitCount:number;callFrame:{functionName:string;url:string}}[];
  const hotspots = samples.filter(n => n.hitCount > 0).sort((a,b) => b.hitCount-a.hitCount).slice(0,8)
    .map(n => ({function:n.callFrame.functionName, source: n.callFrame.url.replace(sdd, '<sdd>'), samples:n.hitCount}));
  const childUsage = {} as Record<string,string[]>;
  if (process.platform === 'darwin') {
    for (const side of ['sdd','forge'] as const) {
      const hook = command(side,'hook');
      const r = launch({...hook,file:'/usr/bin/time',args:['-lp',hook.file,...hook.args]});
      assert.equal(r.status,0);
      inspect(side,'hook',r.stdout);
      childUsage[side] = r.stderr.trim().split('\n').map(line => line.trim())
        .filter(line => /^(real|sys|user) |instructions retired|block (input|output)|page faults|context switches/.test(line));
    }
  }
  return {isolated_true_process:summarize(isolatedTrue),isolated_acceptance_process:summarize(isolatedAcceptance),isolated_acceptance_raw_ms:isolatedAcceptance,direct_acceptance_process:summarize(directAcceptance),profiled_hook_resource_usage:childUsage,true_spawn: summarize(noop), node_start_and_print: summarize(nodeNoop), native_ping:summarize(ping), sdd_hook_cpu_samples:hotspots};
}
async function decisions() {
  const {HOSTS,ALLOW_CASES,WARNING_CASES,preparePolicyFixtures,encodePolicyCase,parseHostDecision} = await import('../tests/adversarial/cases.ts');
  preparePolicyFixtures(project);
  preparePolicyFixtures(sddProject);
  const report = [];
  for (const host of HOSTS) {
    const emit = host === 'copilot' || host === 'antigravity' ? host : 'exit';
    const sddCmd = baseline('sdd-soft-guard', ['--emit', emit]);
    const fastCmd = {file:fast,args:['hook','--host',host,project]};
    let baselineMatches = 0, forgeMatches = 0;
    for (const sample of ALLOW_CASES) {
      const input = encodePolicyCase(host, sample);
      const a = launch({...sddCmd,input}), b = launch({...fastCmd,input});
      let aDecision;
      if (emit === 'exit') {
        assert.ok(a.status === 0 || (a.status === 2 && a.stderr.trim()), 'malformed baseline exit verdict');
        aDecision = a.status ? 'deny' : 'allow';
      } else {
        assert.equal(a.status,0);
        const body = JSON.parse(a.stdout);
        aDecision = emit === 'copilot' ? body.permissionDecision : body.decision;
        assert.ok(['allow','deny'].includes(aDecision));
      }
      baselineMatches += Number(aDecision === 'allow');
      forgeMatches += Number(parseHostDecision(host,b.status,b.stdout) === 'allow' && b.stderr === '');
    }
    let warned = 0;
    for (const sample of WARNING_CASES) {
      const res = launch({...fastCmd,input:encodePolicyCase(host,sample)});
      warned += Number(parseHostDecision(host,res.status,res.stdout) === 'allow' && res.stderr.trimEnd() === 'forge warning: ' + sample.code);
    }
    report.push({host,warned,warning_samples:WARNING_CASES.length,expected:'allow',samples:ALLOW_CASES.length,sdd_matches:baselineMatches,forge_matches:forgeMatches});
  }
  return report;
}
const output = path.join(import.meta.dirname,'latest-report.json');
const regimes = ['pureHarnessEngineBatch', 'pureHarnessEnginePerSpawn', 'incrementalVerifiedBatch', 'coldMutatedSandboxedCycle'] as const;
type Regime = typeof regimes[number];
type Samples = {sdd:number[]; forge:number[]};
const datasets = [], results: Partial<Record<Regime,ReturnType<typeof comparison>>> = {};
function comparison(raw_ms: Samples) {
  const sdd = summarize(raw_ms.sdd), forge = summarize(raw_ms.forge);
  return {sdd,forge,speedup:sdd.median_ms/forge.median_ms,raw_ms};
}
let errors = 0, started = false;
try {
  assert.equal(JSON.parse(ok({...node('build-fast'),cwd:harness})).built,true);
  const loadBefore = hostLoad();
  let controls, policy;
  const floors = [], digestSamples = [], verifySamples = [], checkoutSamples = [];
  for (const group of ['pure','real'] as const) {
    project = path.join(temp,group+'-forge');
    sddProject = path.join(temp,group+'-sdd');
    appTest = group === 'pure' ? probe : realTest;
    revision = 0;
    datasets.push(prepare());
    assert.equal(JSON.parse(ok(node('daemon','start'))).running,true);
    started = true;
    expectCached = false;
    functionalCycle('forge',true);
    functionalCycle('sdd',false);
    // Negative control uses actual edits and the same production drift checkers.
    for (const root of [project,sddProject]) {
      const file = path.join(root,req), original = fs.readFileSync(file,'utf8');
      try {
        fs.writeFileSync(file,original.replace('Double','Triple'));
        assert.equal(root === project ? specSnapshot(root,true).status : checkSpecDrift({feature,projectRoot:root}).status,
          root === project ? 'DRIFT' : 'UNDECLARED_DRIFT');
      } finally { fs.writeFileSync(file,original); }
    }
    if (group === 'real') controls = await profile();
    for (const regime of regimes.filter(key => key.startsWith('pure') === (group === 'pure'))) {
      const batch = regime !== 'pureHarnessEnginePerSpawn', cold = regime === 'coldMutatedSandboxedCycle';
      const samples: Samples = {forge:[],sdd:[]};
      const pre = daemon(), before = checked;
      for (let i=0;i<rounds;i++) {
        if (cold) {
          revision = i+1;
          for (const root of [project,sddProject]) fs.writeFileSync(path.join(root,'src/order.mjs'),sourceFor(revision));
          // Calibrate the new revision before timing its first uncached verification.
          const calibration = JSON.parse(ok({...node('gate-calibration'),timeout:240000}));
          assert.equal(calibration.worktree_digest,worktreeFingerprint(project).digest);
        }
        expectCached = regime === 'incrementalVerifiedBatch';
        alternate(i, () => samples.sdd.push(functionalCycle('sdd',false)), () => samples.forge.push(functionalCycle('forge',batch)));
      }
      const post = daemon();
      assert.equal(pre.pid,post.pid);
      assert.equal(post.requests-pre.requests-1,rounds*(batch ? 1 : 28));
      assert.equal(checked-before,rounds*56);
      results[regime] = comparison(samples);
    }
    if (group === 'real') {
      for (let i=0;i<rounds;i++) {
        floors.push(spawnFloorCycle());
        const begin = performance.now();
        const fingerprint = worktreeFingerprint(project);
        digestSamples.push(performance.now()-begin);
        assert.equal(fingerprint.digest,json(path.join(project,'changes',id,'evidence/verify.json')).worktree_digest);
        const copying = performance.now();
        await inVerificationCopy(project,fingerprint.head,async cwd => {
          assert.equal(worktreeFingerprint(cwd).digest,fingerprint.digest);
        });
        checkoutSamples.push(performance.now()-copying);
      }
      validateReuseControls();
      for (let i=0;i<=rounds;i++) {
        const begin = performance.now();
        const response = await handleDaemonRequest({op:'verify'},project);
        const ms = performance.now()-begin;
        assert.equal(response.exitCode,0,response.stderr);
        assert.equal(JSON.parse(response.stdout).cached_test_execution,true);
        if (i>0) verifySamples.push(ms);
      }
      policy = await decisions();
    }
    ok(rpc('shutdown')); started = false;
  }
  assert.ok(controls && policy);
  const adversarialWarningRate = policy.reduce((n,p)=>n+p.warned,0)/policy.reduce((n,p)=>n+p.warning_samples,0);
  const cold = results.coldMutatedSandboxedCycle!, perSpawn = results.pureHarnessEnginePerSpawn!;
  const uncached = results.pureHarnessEngineBatch!;
  const mandatoryThresholds = {
    incremental_verified_batch_at_least_100x: results.incrementalVerifiedBatch!.speedup >= 100,
    uncached_sandboxed_batch_at_least_40x: uncached.speedup >= 40,
    per_spawn_sandboxed_at_least_14x: perSpawn.speedup >= 14,
    cold_mutated_sandboxed_at_least_14x: cold.speedup >= 14,
    adversarial_warning_accuracy_100pct: adversarialWarningRate === 1,
    operational_errors_zero: errors === 0,
  };
  const correctAllows = policy.every(row => row.samples === row.sdd_matches && row.samples === row.forge_matches);
  const passes = Object.values(mandatoryThresholds).every(Boolean) && correctAllows;
  const sandbox = controls.isolated_acceptance_process.median_ms, floor = summarize(floors);
  const sandboxedTrue = controls.isolated_true_process.median_ms;
  const measuredFloors = {
    sandbox_exec_true_ms: process.platform === 'darwin' ? sandboxedTrue : null,
    posix_spawn_28_true_ms: floor.median_ms,
  };
  const report = {claim,verdict:passes?'PASS':'FAIL',rounds,errors,adversarialWarningRate,correctAllows,mandatoryThresholds,measuredFloors,...results,
    generated_at:new Date().toISOString(),node:process.version,platform:process.platform,arch:process.arch,
    controls:{...controls,private_checkout_create_validate_remove_ms:summarize(checkoutSamples),cached_verify_in_process_ms:summarize(verifySamples),worktree_digest_ms:summarize(digestSamples),spawn_28:floor,raw_spawn_28_ms:floors},
    bounds:{cold_max_speedup_at_measured_sandbox_cost:cold.sdd.median_ms/sandbox,cold_sandbox_share:sandbox/cold.forge.median_ms,
      cold_other_ms:cold.forge.median_ms-sandbox,uncached_max_speedup_at_measured_floor:uncached.sdd.median_ms/sandboxedTrue,
      per_spawn_max_speedup_at_measured_floor:perSpawn.sdd.median_ms/(floor.median_ms+sandboxedTrue)},
    methodology:{
      limiter:'Separate controls measure 28 OS spawns, Node startup, native RPC, unsandboxed and sandboxed acceptance. Amdahl bounds hold the measured component constant and remove all other Forge costs.',
      tuning:'Same Node, warm portable compile caches, byte-identical starting trees, release native clients, warm daemon. SDD uses its production CLI per host event.',
      limits:'Bounds use independently measured wall-time medians for the sandbox wrapper running true, 28 sequential true launches, and sandboxed Node acceptance. Shared-machine scheduling and filesystem caching can move them. The cold path fingerprints the current inputs before and after live sandboxed verification.',
      errors:'A nonzero child exit, missing verdict, wrong command, stale output, missing daemon request or invalid receipt aborts measurement. Policy denials are checked separately.',
      repetition:'Seven rounds per regime, alternating SDD first on even rounds and Forge first on odd rounds. Speedup is the ratio of wall-time medians.',
      relevance:'One caller, small Orders repo and 25 hooks. Both pure regimes execute the calibrated shell probe on every round; Forge forces verification and checks cached_test_execution is false. Incremental reuses a primed Node proof. Cold changes the unstaged revision and reruns mutation calibration before each timed pair. Calibration time is excluded. SDD executes its configured command every round.',
      work:'Timers include creating the spec baseline, checking drift, doctor, generated manifest check, 20 reads and 5 write decisions, and receipt inspection. Batch uses one client for 30 operations. Per-spawn uses the production spec functions in the caller plus 28 client launches per side. Internal child processes are additional. Negative drift probes run outside timing.',
    },datasets,policy,validated_responses:checked,sdd_distinct_receipts:observed.size,load_before:loadBefore,load_after:hostLoad()};
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({output,verdict:report.verdict,mandatoryThresholds,results,adversarialWarningRate,errors}));
  assert.ok(passes,'Mandatory QA benchmark thresholds failed');
} catch (error) {
  if (!(error instanceof Error && error.message === 'Mandatory QA benchmark thresholds failed')) {
    errors++;
    fs.writeFileSync(output,JSON.stringify({claim,verdict:'inconclusive',errors,error:String(error),...results},null,2)+'\n');
  }
  throw error;
} finally {
  try { if (started) ok(rpc('shutdown')); } finally { fs.rmSync(temp,{recursive:true,force:true,maxRetries:6,retryDelay:100}); }
}
