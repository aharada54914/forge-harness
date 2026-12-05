// Hypotheses recorded before timing: >=20x for 28 process launches and >=100x for one batch.
// Run with node benchmarks/vs-sdd-forge.ts. The native build happens before measurement.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { initChangeLedger, writeStateAtomic } from '../src/ledger/epoch-store.ts';
import { toYaml } from '../src/packs/yaml.ts';
import type { WorkflowRun } from '../src/contracts.ts';

const harness = path.resolve(import.meta.dirname, '..');
const sdd = path.resolve(process.env.SDD_FORGE_ROOT ?? path.join(harness, '../sdd-forge'));
const scripts = path.join(sdd, 'plugins/sdd-quality-loop/scripts/v2');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-comparison-')));
const project = path.join(temp, 'orders-forge');
const sddProject = path.join(temp, 'orders-sdd');
const cache = path.join(temp, 'node-cache');
const fast = path.join(harness, '.forge/bin/forge-fast');
const cli = path.join(harness, 'bin/forge.mjs');
const hook = path.join(harness, 'bin/forge-hook.mjs');
const env = { ...process.env, NODE_COMPILE_CACHE: cache, NODE_COMPILE_CACHE_PORTABLE: '1' };
for (const k of ['NODE_DISABLE_COMPILE_CACHE', 'PAYLOAD']) delete (env as NodeJS.ProcessEnv)[k];
const rounds = 7;
const feature = 'orders';
const task = 'T-001';
const id = 'CHG-001';
const ops = ['sync', 'doctor', 'hook', 'gate'] as const;
type Op = typeof ops[number];
type Side = 'sdd' | 'forge' | 'node';
type Call = { file: string; args: string[]; input?: string; cwd?: string };
type Sample = Record<Op | 'hook25' | 'cycle' | 'wall', number>;
const claim = 'On the warm orders fixture, the 28-operation cycle is at least 20x faster with individual native calls and at least 100x faster with a single native batch, compared with the shipped SDD CLI pipeline.';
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
    cwd, env: vars, input: c.input ?? '', encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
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
  {op: 'sync-check'}, {op: 'doctor'},
  ...hooks.map(payload => ({op: 'hook', host: 'antigravity', payload})),
  {op: 'verify'},
];
const batchCall = {file: fast, args: ['batch', project], input: JSON.stringify(batchOps)};
function command(side: Side, op: Op): Call {
  if (side === 'sdd') {
    if (op === 'sync') return {file: process.execPath, cwd: sddProject, args: [path.join(sdd, 'scripts/sync-ssot.mjs'), '--root', sdd, '--check', '--json']};
    if (op === 'doctor') return baseline('sdd-doctor', ['--json']);
    if (op === 'gate') return baseline('run-sdd-gate', ['--feature', feature, '--task', task, '--changed-files', 'src/order.mjs']);
    return {...baseline('sdd-soft-guard', ['--emit', 'antigravity']), input};
  }
  if (side === 'node') {
    if (op === 'hook') return {file: process.execPath, args: [hook, '--host', 'antigravity', '--cwd', project], input};
    if (op === 'sync') return node('manifest', 'sync', '--check');
    return node(op === 'gate' ? 'verify' : 'doctor');
  }
  if (op === 'hook') return {file: fast, args: ['hook', '--host', 'antigravity', project], input};
  return rpc(op === 'sync' ? 'sync-check' : op === 'gate' ? 'verify' : 'doctor');
}

const observed = new Set<string>();
let checked = 0;
function inspect(side: Side, op: Op, stdout: string) {
  const v = JSON.parse(stdout);
  if (op === 'hook') return assert.equal(v.decision, 'allow');
  if (side === 'sdd') {
    if (op === 'sync') return assert.deepEqual(v, {exitCode: 0, target: 'all', check: true, fatals: [], violations: [], updated: []});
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
    assert.equal(v.coverage.commandsRun, 0);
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
  assert.ok(v.checks.every((c: { exitCode: number }) => c.exitCode === 0));
  const detail = (name: string) => v.checks.find((c: {name: string}) => c.name === name)?.detail;
  assert.equal(detail('manifest').ok, true);
  assert.ok(detail('comments').files > 0);
  assert.deepEqual(detail('ledger:' + id), {state: 'SPEC_EVALUATING', fencing_token: 2, spec_refs: 2});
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
  const r = launch(batchCall);
  assert.equal(r.status, 0, r.stderr);
  const verdicts = JSON.parse(r.stdout);
  assert.ok(Array.isArray(verdicts));
  assert.equal(verdicts.length, batchOps.length);
  for (const [index, request] of batchOps.entries()) {
    const verdict = verdicts[index];
    assert.equal(verdict.exitCode, 0, verdict.stderr);
    assert.equal(verdict.stderr, '');
    const op = request.op === 'sync-check' ? 'sync' : request.op === 'verify' ? 'gate' : request.op;
    assert.ok(op === 'sync' || op === 'gate' || op === 'doctor' || op === 'hook');
    inspect('forge', op, verdict.stdout);
    checked++;
  }
  return {cycle: r.ms, wall: performance.now() - start};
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
function summary(samples: Sample[]) {
  return Object.fromEntries(Object.keys(samples[0]).map(k => [k, summarize(samples.map(s => s[k as keyof Sample]))]));
}

function prepare() {
  fs.mkdirSync(project);
  const req = 'specs/orders/requirements.md';
  put(req, '# Orders\n\n- AC-001: Double the quantity.\n');
  put('specs/orders/design.md', '# Orders\n\nCompute quantity times two.\n');
  put('specs/orders/tasks.md', '# Orders\n\n## T-001 Calculate fees\nApproval: Approved\nStatus: Implementation Complete\nRisk: standard\n\n### Scope\n- src/order.mjs\n\n### Done When\n- AC-001 passes.\n');
  put('sdd/guardrails.yaml', fs.readFileSync(path.join(sdd, 'sdd/guardrails.example.yaml'), 'utf8'));
  put('src/order.mjs', 'export const fee = quantity => quantity * 2;\n');
  const git = (...args: string[]) => ok({file: 'git', args: ['-c','core.hooksPath=' + os.devNull, ...args]}).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c','user.name=Benchmark','-c','user.email=benchmark@localhost','-c','commit.gpgSign=false','commit','-qm','Orders fixture');
  const head = git('rev-parse','HEAD');
  assert.equal(JSON.parse(ok(baseline('record-spec-baseline',['--feature',feature], project))).status,'RECORDED');
  const synced = JSON.parse(ok(node('manifest','sync')));
  assert.ok(synced.ok && synced.writtenFiles.length > 0);
  const base = 'changes/' + id;
  const predicate = {summary: 'Double the order quantity', check_commands: ['node --test']};
  const predFile = base + '/exit-predicate.json';
  put(predFile, JSON.stringify({exit_predicate: predicate, playbook: 'auto'}) + '\n');
  const hash = (name: string) => sha(fs.readFileSync(path.join(project, name)));
  put(base + '/change.yaml', toYaml({
    schema: 'forge-change-request/v1', change_id: id, execution_mode: 'overdrive', change_kind: 'feature',
    title: predicate.summary, status: 'Open', risk_tier: 'tier-1', decision_trail_path: base + '/decisions.tsv',
    living_spec_refs: [predFile, req].map(file => ({layer: 'system-spec', path: file, baseline_sha256: hash(file)})),
    blast_radius: {affected_contexts: [], affected_layers: ['app','tests'], breaking_change: false, stale_artifacts: []},
    compatibility: {strategy: 'backward-compatible', characterization_tests_required: false}, rollback_plan: 'Revert the feature commit.',
  }));
  const run: WorkflowRun = {
    schema: 'forge-workflow-ledger/v1', run_id: 'run-benchmark-orders', change_id: id,
    change_kind: 'feature', execution_mode: 'overdrive', risk_tier: 'tier-1', fencing_token: 1, state: 'SCOPING',
    coverage_complete: false, open_questions_count: 0, exit_predicate: predicate, spec_baseline_sha256: hash(predFile),
    history: [{from: 'INIT', to: 'SCOPING', actor: 'kernel', git_sha: head, timestamp: new Date().toISOString()}],
  };
  initChangeLedger(project, run);
  writeStateAtomic(project, id, current => ({...current, state: 'SPEC_EVALUATING',
    history: [...current.history, {from: 'SCOPING', to: 'SPEC_EVALUATING', actor: 'kernel', git_sha: head, timestamp: new Date().toISOString()}]}));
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
    tracked_app_files: git('ls-files').split('\n').length, forge_generated_files: synced.writtenFiles.length, committed_epochs: 2,
    sdd_sha: ok({file:'git', args:['-C', sdd, 'rev-parse', 'HEAD']}).trim(), native_sha256: hashAbsolute(fast)};
}
function hashAbsolute(file: string) { return sha(fs.readFileSync(file)); }

function daemon() { return JSON.parse(ok(rpc('daemon-status'))); }
function hostLoad() {
  const command = process.platform === 'darwin' ? ['-Aro','pcpu,comm'] : ['-eo','pcpu,comm','--sort=-pcpu'];
  const top = ok({file:'ps',args:command}).split('\n').slice(1,7).map(line => {
    const match = /^\s*([\d.]+)\s+(.*)$/.exec(line);
    return match ? {cpu_pct: Number(match[1]), program: path.basename(match[2])} : null;
  });
  return {uptime: ok({file:'uptime',args:[]}).trim(), load: os.loadavg(), cores: os.availableParallelism(), top};
}
function profile() {
  // Separate from headline runs. These controls estimate process-start cost on this machine.
  const noop: number[] = [], nodeNoop: number[] = [], ping: number[] = [];
  for (let i = 0; i < rounds; i++) {
    for (const [cmd, list, expected] of [
      [{file: '/usr/bin/true', args: []}, noop, ''],
      [{file:process.execPath, args:['-e','process.stdout.write("ready")']},nodeNoop,'ready'],
      [rpc('ping'),ping,'pong\n'],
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
  return {profiled_hook_resource_usage:childUsage,true_spawn: summarize(noop), node_start_and_print: summarize(nodeNoop), native_ping:summarize(ping), sdd_hook_cpu_samples:hotspots};
}
async function decisions() {
  const {HOSTS,ALLOW_CASES,preparePolicyFixtures,encodePolicyCase,parseHostDecision} = await import('../tests/adversarial/cases.ts');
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
      forgeMatches += Number(parseHostDecision(host,b.status,b.stdout) === 'allow');
    }
    report.push({host,expected:'allow',samples:ALLOW_CASES.length,sdd_matches:baselineMatches,forge_matches:forgeMatches});
  }
  return report;
}
const output = path.join(import.meta.dirname,'latest-report.json');
const previous = fs.existsSync(output) ? json(output) : undefined;
const firstMeasurement = previous?.first_measurement ?? (previous?.operational_errors === 0 ? {
  setup: 'Original interleaved run on a shared feature repo; SDD receipts preceded Forge verification.',
  generated_at: previous.generated_at, raw_samples_ms: previous.raw_samples_ms,
  summaries: previous.summaries, speedup_x: previous.speedup_x, controls: previous.controls,
  load_before: previous.load_before, load_after: previous.load_after,
  operational_errors: previous.operational_errors, requests_served: previous.requests_served,
  native_sha256: previous.dataset.native_sha256, sdd_sha: previous.dataset.sdd_sha,
} : undefined);
let started = false;
try {
  const build = JSON.parse(ok({...node('build-fast'), cwd: harness}));
  assert.equal(build.built, true);
  const dataset = prepare();
  const loadBefore = hostLoad();
  const startDaemon = launch(node('daemon','start'));
  assert.equal(startDaemon.status,0,startDaemon.stderr);
  assert.equal(JSON.parse(startDaemon.stdout).running,true);
  started = true;
  // Both products see populated compile caches and full valid artifacts before sampling.
  timed('sdd','gate');
  for (const op of ops) for (const side of ['sdd','forge','node'] as const) timed(side,op);
  batchCycle();
  const controls = profile();
  const pre = daemon();
  const driverStart = performance.now();
  const cpuStart = process.cpuUsage();
  const samples: {sdd:Sample[];forge:Sample[]} = {sdd:[],forge:[]};
  const batchSamples: {sdd: Sample[]; forge: ReturnType<typeof batchCycle>[]} = {sdd: [], forge: []};
  const floorSamples: number[] = [];
  const checkedBefore = checked;
  for (let i = 0; i < rounds; i++) {
    samples.sdd.push(cycle('sdd'));
    samples.forge.push(cycle('forge'));
    floorSamples.push(spawnFloorCycle());
    batchSamples.sdd.push(cycle('sdd'));
    batchSamples.forge.push(batchCycle());
  }
  const timedVerdicts = checked - checkedBefore;
  assert.equal(timedVerdicts, rounds * 28 * 4);
  const driverMs = performance.now() - driverStart;
  const cpu = process.cpuUsage(cpuStart);
  const post = daemon();
  assert.equal(pre.pid,post.pid);
  const served = post.requests - pre.requests - 1; // exclude the status query itself
  assert.equal(served, rounds * (28 + 1), 'a native invocation fell back or missed the daemon');
  // The independent warm probes have no intervening SDD telemetry writes.
  const micros = {true_spawn: [] as number[], ping: [] as number[], sync: [] as number[], verify: [] as number[]};
  for (let i = 0; i < rounds; i++) {
    const noop = launch({file: '/usr/bin/true', args: []});
    assert.equal(noop.status, 0);
    assert.equal(noop.stdout, '');
    micros.true_spawn.push(noop.ms);
    const ping = launch(rpc('ping'));
    assert.equal(ping.status, 0);
    assert.equal(ping.stdout, 'pong\n');
    micros.ping.push(ping.ms);
    micros.sync.push(timed('forge', 'sync'));
    micros.verify.push(timed('forge', 'gate'));
  }
  const afterMicros = daemon();
  assert.equal(post.pid, afterMicros.pid);
  assert.equal(afterMicros.requests - post.requests - 1, rounds * 3);
  const microSummary = Object.fromEntries(Object.entries(micros).map(([op,times]) => [op,summarize(times)]));
  const summaries = {sdd:summary(samples.sdd),forge:summary(samples.forge)};
  const floor = summarize(floorSamples);
  const perSpawnCycle = {
    sdd: summaries.sdd.cycle, forge: summaries.forge.cycle, trueSpawnFloor: floor,
    speedup: summaries.sdd.cycle.median_ms / summaries.forge.cycle.median_ms,
    ratio_to_measured_floor: summaries.forge.cycle.median_ms / floor.median_ms,
    forge_requests_per_cycle: 28, verified_outputs_per_side: rounds * 28,
    raw_spawn_floor_ms: floorSamples,
  };
  const batchSdd = summarize(batchSamples.sdd.map(s => s.cycle));
  const batchForge = summarize(batchSamples.forge.map(s => s.cycle));
  const overdriveBatchCycle = {
    sdd: batchSdd, forge: batchForge, speedup: batchSdd.median_ms / batchForge.median_ms,
    forge_requests_per_cycle: 1, verified_outputs_per_side: rounds * 28, raw_samples_ms: batchSamples,
  };
  const meetsSpeedTargets = perSpawnCycle.speedup >= 20 && overdriveBatchCycle.speedup >= 100;
  const standalone: Record<string,unknown> = {};
  for (const op of ops) {
    const cold = [], warm = [];
    for (let i=0;i<rounds;i++) {
      // Unique empty cache for each cold process. OS filesystem pages stay warm for both sides.
      cold.push(timed('node',op,{...env,NODE_COMPILE_CACHE:path.join(temp,'cold-'+op+'-'+i)}));
      warm.push(timed('node',op));
    }
    standalone[op] = {empty_cache:summarize(cold),populated_cache:summarize(warm),raw_ms:{cold,warm}};
  }
  const loadAfter = hostLoad();
  const policy = await decisions();
  const isAccurate = policy.every(p => p.samples === p.forge_matches);
  const gate = microSummary.verify.median_ms, sync = microSummary.sync.median_ms;
  const fastestWork = summaries.forge.cycle.median_ms/28;
  const report = {
    claim, generated_at:new Date().toISOString(), node:process.version, platform:os.platform(), arch:os.arch(),
    verdict:meetsSpeedTargets ? 'Both median speedup targets met on this workload' : 'Median speedup target missed on this workload',
    perSpawnCycle, overdriveBatchCycle,
    rounds, operational_errors:0, timed_verdicts:timedVerdicts,
    validated_performance_responses:checked,
    thresholds:{per_spawn_at_least_20x:perSpawnCycle.speedup >= 20, batch_at_least_100x:overdriveBatchCycle.speedup >= 100,
      per_spawn_within_2x_of_control:perSpawnCycle.ratio_to_measured_floor < 2, batch_within_8_ms:batchForge.median_ms <= 8,
      warm_sync_and_verify_under_0_8_ms:sync < 0.8 && gate < 0.8,
      native_ping_median_under_1_ms:microSummary.ping.median_ms < 1},
    methodology:{
      limiter:'Separate subprocess controls estimate OS spawn, Node startup and native socket overhead. Native verify and sync also validate watched inputs on a hit.',
      tuning:'Same Node executable and portable compile cache, primed SDD CLI, optimized native build, warmed per-project daemon. One sequential caller.',
      bounds:{forge_average_ms_per_spawn_at_median_cycle:fastestWork,
        required_average_ms_per_spawn_for_100x:summaries.sdd.cycle.median_ms/100/28,
        observed_28_noop_spawns_ms:floor.median_ms},
      correctness:'Each of the 784 paired-comparison verdicts is checked at its position. The daemon PID stays constant and the request counter must advance by 203 timed requests. SDD gate receipts are checked by unique run ID.',
      repetition:'Seven rounds each run SDD, individual Forge, 28 true processes, SDD again, then batched Forge. Each speedup is the ratio of its pair of median cycle times. Cycle measures process waits including stdio. Wall also includes output assertions.',
      relevance:'One caller submits a known session plan on a small repository. Both modes use 20 read and 5 proposed application write hook checks, one drift check, doctor and the deterministic gate. Hooks evaluate permission only.',
      limits:['The true control measures this driver, OS process startup and exit on this machine. It is an empirical lower-bound reference.',
        'Standalone RPCs can reuse previous check results after validating watched inputs. Every batch dispatches doctor, manifest sync --check and verify through their normal CLI handlers in the warm daemon and evaluates every hook.',
        'The batch benefit requires operations known at submission. Interactive calls awaiting new tool inputs pay the individual-call cost.',
        'SSOT operations differ: SDD checks its complete source checkout, Forge checks the four generated project adapters.',
        'A/B use byte-identical copies of the feature project. SDD gate receipts stay in its private copy. Warm daemon initialization and process startup controls are separately reported.',
        'The default doctors and gates have different coverage. SDD scans drift and changed-source sensors and writes receipts. Forge checks schema, spec references, epoch chain, source and adapter drift.',
        'Application test execution, reviews, deployment and initialization are excluded for both. Standalone cold means empty compile cache with warm OS pages.',
        'The untimed cross-product policy comparison covers benign allow fixtures only. The local redteam test suite owns the denial matrix.'],
    },
    dataset, tuning:{NODE_COMPILE_CACHE:'isolated run directory',NODE_COMPILE_CACHE_PORTABLE:'1',daemon_start_ms:startDaemon.ms},
    first_measurement:firstMeasurement, steady_state:{summary:microSummary,raw_ms:micros,rpcs_served:rounds*3},
    driver_cpu_pct:100 * (cpu.user + cpu.system) / (1000 * driverMs), controls, load_before:loadBefore, load_after:loadAfter, raw_samples_ms:samples, summaries, standalone_node_cli:standalone,
    feature_cycle_shares:{sdd_hooks_pct:100*summaries.sdd.hook25.median_ms/summaries.sdd.cycle.median_ms,
      forge_hooks_pct:100*summaries.forge.hook25.median_ms/summaries.forge.cycle.median_ms},
    requests_served:served, runtime_gate_reports:observed.size, enforcement:{scope:'benign allow cases only',
      by_host:policy, samples_per_side:policy.reduce((n,p)=>n+p.samples,0), forge_all_labels_correct:isAccurate},
  };
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({output, perSpawnCycle:perSpawnCycle.speedup, overdriveBatchCycle:overdriveBatchCycle.speedup,
    floor_ratio:perSpawnCycle.ratio_to_measured_floor, batch_ms:batchForge.median_ms, enforcement:report.enforcement}));
  if (!meetsSpeedTargets || !isAccurate) process.exitCode = 1;
} catch (err) {
  fs.writeFileSync(output, JSON.stringify({claim,generated_at:new Date().toISOString(),verdict:'inconclusive',operational_errors:1,first_measurement:firstMeasurement,
    validated_performance_responses:checked,error:String(err)},null,2)+'\n');
  throw err;
} finally {
  try { if (started) ok(rpc('shutdown')); } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}
