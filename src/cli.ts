import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ForgeError, HOST_IDS, type HostId, type RiskTier, type WorkflowRun } from './contracts.ts';
import { buildNativeFastClient, ensureDaemonRunning, MAX_FRAME_BYTES, queryDaemonOrFallback, runKernelBatch, type DaemonRequest, type DaemonResponse } from './daemon/kernel-daemon.ts';
import { DaemonCheckCache } from './daemon/check-cache.ts';
import { syncHostAdapters, installPluginToHosts } from './hostgen/sync.ts';
import { readState, verifyCommittedProjection } from './ledger/epoch-store.ts';
import { jcsSha256 } from './pure/jcs.ts';
import { validateAgainstSchemaFile } from './pure/schema-validator.ts';
import { evaluatePreToolHook, runIsolationPreflight, scanAntiAlibi } from './security/hook-guard.ts';
import { finding, gitHead, makeDiagnostic, readYamlFile, scrubSecrets, sha256File, walk, type Diagnostic, type Finding } from './packs/support.ts';

const HARNESS = fileURLToPath(new URL('../', import.meta.url));
const HELP = [
  'Forge Harness 6.0  •  forge <command> [options] [--json]',
  '',
  'init [directory]                      Install project adapters and build the native client',
  'build-fast                            Compile .forge/bin/forge-fast',
  'daemon start|stop|status              Manage the per-project warm kernel',
  'batch [directory]                     Evaluate a JSON array of sync-check, doctor, hook or verify operations from stdin',
  '                                      Each entry has an op. For hook, include the host event as payload and optionally host.',
  '                                      Returns ordered {exitCode, stdout, stderr} rows. A denied hook fails the batch.',
  'doctor [--isolation-preflight]        Check runtime or preflight the current environment',
  'manifest sync [--check]               Generate or compare the four host adapters',
  'plugin install [--only HOST,...] [--dry-run] [--stage-only]',
  '',
  'overdrive <goal> --check CMD... [--change CHG-NNN] [--merged-sha SHA]',
  'overdrive --resume CHG-NNN            Continue the stored exit predicate',
  'unblock CHG-NNN --reverify            Recheck isolation and refresh a blocked grant',
  'verify [--scope all|app|ddd|sql|cloud] Run project sensors',
  'eval --phase spec|gate|visual --change CHG-NNN [--print-inputs]',
  'diagnose <symptom> [--attack-premise --change ID --gate ID --premise TEXT --probe CMD]',
  'interrogate --findings FILE           Check existing local regression tests',
  'comment-sicko [file ...]              Scan source comments for anti-alibi findings',
  'arena <question> --candidates FILE [--change CHG-NNN]',
  'hillclimb --metric CMD [--min-runs N]',
  'ablate --target FILE [--check CMD]',
  'wfi create|revise|audit|approve|apply|verify|reject|show [WFI-NNN] [--payload FILE]',
  'ketchup CHG-NNN [--transcript FILE] [--reviewer-model NAME]',
  '',
  'domain validate|review|lock           Validate and review domain/domain.yaml',
  'domain statechart SPEC [--mutations FILE] [--view FILE] [--name NAME]',
  'sql validate|verify|handoff [--contract FILE] [--migrations DIR] [--baseline-ref REF]',
  'sql verify [--verifier CMD]            Run the isolated target-engine verifier',
  'cloud plan|validate [--unit NAME] [--write-workflow]',
  'dashboard [--export FILE | --serve [--port N]]',
  'status                                Print the dashboard snapshot',
  'verify-skill init APP                 Generate the verification skill and feature map',
  '--warmup                              Preload modules into the local compile cache',
  '--version, --help',
].join('\n');

function usage(message: string): never {
  throw new ForgeError('INVALID_ARGUMENT', 2, message);
}

type Definitions = NonNullable<ParseArgsConfig['options']>;
function argumentsFor(args: string[], config: { strings?: string[]; flags?: string[]; repeated?: string[]; max?: number } = {}) {
  const options: Definitions = {};
  for (const name of config.strings ?? []) options[name] = { type: 'string' };
  for (const name of config.flags ?? []) options[name] = { type: 'boolean' };
  for (const name of config.repeated ?? []) options[name] = { type: 'string', multiple: true };
  const { values, positionals } = parseArgs({ args, options, strict: true, allowPositionals: true });
  if (positionals.length > (config.max ?? 0)) usage('Unexpected positional argument: ' + positionals[config.max ?? 0]);
  return {
    pos: positionals,
    flag: (key: string) => values[key] === true,
    all: (key: string): string[] => values[key] as string[] | undefined ?? [],
    get: (key: string): string | undefined => values[key] as string | undefined,
    need: (key: string): string => values[key] as string || usage('Missing --' + key),
  };
}

function integer(raw: string | undefined, label: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) usage(label + ' must be an integer from ' + min + ' to ' + max);
  return n;
}

function changeId(id: string | undefined): string {
  if (!id || !/^CHG-\d{3,}$/.test(id)) usage('A change ID matching CHG-NNN is required');
  return id;
}

function object(v: unknown): Record<string, unknown> {
  if (!v || Array.isArray(v) || typeof v !== 'object') usage('Expected a JSON object');
  return v as Record<string, unknown>;
}

function documentAt(root: string, file: string): unknown {
  return JSON.parse(readFileSync(resolve(root, file), 'utf8'));
}

function arrayAt(root: string, file: string): Record<string, unknown>[] {
  const data = documentAt(root, file);
  if (!Array.isArray(data)) usage('Expected a JSON array in ' + file);
  return data.map(object);
}

function localFile(root: string, file: string): string {
  const real = realpathSync(resolve(root, file));
  const rel = relative(realpathSync(root), real);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !statSync(real).isFile()) usage('Expected a project file: ' + file);
  return real;
}

function report(body: unknown, exitCode = 0, json = true): DaemonResponse {
  const stdout = typeof body === 'string' && !json ? body : JSON.stringify(body, null, json ? undefined : 2);
  return { exitCode, stdout: stdout + '\n' };
}

function result(body: unknown, json: boolean): DaemonResponse {
  const v = object(body);
  const detail = v.diagnostic ? object(v.diagnostic) : v;
  const code = detail.exit_code ?? detail.exitCode ?? (v.ok === false ? 1 : 0);
  if (typeof code !== 'number' || !Number.isInteger(code)) throw new Error('Invalid kernel exit code');
  return report(body, code, json);
}

function errorResult(err: unknown, json: boolean): DaemonResponse {
  const message = scrubSecrets(err instanceof Error ? err.message : String(err));
  const code = err instanceof ForgeError ? err.code : err instanceof Error && 'code' in err ? String(err.code) : 'COMMAND_FAILED';
  const exitCode = err instanceof ForgeError ? err.exitCode : 2;
  if (json) return report({ status: exitCode === 2 ? 'BLOCKED' : 'FAIL', code, message, exitCode }, exitCode);
  return { exitCode, stdout: '', stderr: message + '\n' };
}

function doctor(root: string, preflight: boolean) {
  if (preflight) {
    const check = runIsolationPreflight(root);
    return { ...check, exitCode: check.ok ? 0 : 2, status: check.ok ? 'PASS' : 'BLOCKED' };
  }
  const manifest = object(documentAt(HARNESS, 'forge-manifest.json'));
  const validation = validateAgainstSchemaFile('forge-manifest.schema.json', manifest, HARNESS);
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const supported = major >= 28 || major === 26 && (minor > 13 || minor === 13 && patch >= 1)
    || major === 24 && (minor > 22 || minor === 22 && patch >= 3);
  return { status: supported && validation.valid ? 'PASS' : 'BLOCKED', exitCode: supported && validation.valid ? 0 : 2,
    node: process.version, version: manifest.version, manifest_errors: validation.errors, project: root };
}

function commentFindings(root: string, files: string[]): Finding[] {
  return files.flatMap((file) => scanAntiAlibi(relative(root, file), readFileSync(file, 'utf8')).map((hit) =>
    finding('ANTI_ALIBI', hit.rule + ': ' + hit.excerpt, 'Remove the suppression or cite its approved exception.', {
      engine: 'comment-sicko', file: relative(root, file), line: hit.line,
    })));
}

const sourceFile = (name: string) => /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|sql|rb|php|c|cc|cpp|h|hpp|sh|ps1)$/.test(name);

type WatchInput = (path: string) => void;

function verifyChange(root: string, id: string, watch?: WatchInput) {
  const name = 'ledger:' + id;
  const dir = join(root, 'changes', id);
  try {
    for (const file of ['state.json', 'change.yaml', '.epochs']) watch?.(join(dir, file));
    if (watch) {
      for (const file of readdirSync(join(dir, '.epochs'))) {
        if (/^epoch-\d+\.json$/.test(file)) watch(join(dir, '.epochs', file));
      }
    }
    const run = verifyCommittedProjection(root, id);
    const request = object(readYamlFile(join(dir, 'change.yaml')));
    const validation = validateAgainstSchemaFile('change-request.schema.json', request, HARNESS);
    if (!validation.valid) throw new Error(validation.errors.join(', '));
    if (request.change_id !== id || request.change_kind !== run.change_kind || request.execution_mode !== run.execution_mode ||
        request.risk_tier !== run.risk_tier) throw new Error('change.yaml and committed ledger disagree');
    if (run.spec_baseline_sha256) {
      const predicate = join(dir, 'exit-predicate.json');
      watch?.(predicate);
      if (sha256File(localFile(root, predicate)) !== run.spec_baseline_sha256) {
        throw new Error('SPEC_DRIFT: ' + relative(root, predicate));
      }
    }
    const refs = request.living_spec_refs as {path: string; baseline_sha256: string}[];
    for (const ref of refs) {
      watch?.(resolve(root, ref.path));
      if (sha256File(localFile(root, ref.path)) !== ref.baseline_sha256) throw new Error('SPEC_DRIFT: ' + ref.path);
    }
    return { name, exitCode: 0, detail: {state: run.state, fencing_token: run.fencing_token, spec_refs: refs.length} };
  } catch (error) {
    return { name, exitCode: 1, detail: scrubSecrets(String(error)) };
  }
}

async function verify(root: string, scope: string, watch?: WatchInput) {
  if (!['all', 'app', 'ddd', 'sql', 'cloud'].includes(scope)) usage('Unknown verify scope: ' + scope);
  const checks: Array<{ name: string; exitCode: number; detail: unknown }> = [];
  if (scope === 'all') {
    const sync = syncHostAdapters(root, HARNESS, { checkOnly: true, watchInput: watch });
    checks.push({ name: 'manifest', exitCode: sync.ok ? 0 : 1, detail: sync });
    const changes = join(root, 'changes');
    watch?.(changes);
    if (existsSync(changes)) {
      for (const schema of ['workflow-ledger', 'change-request']) watch?.(join(HARNESS, 'schemas', schema + '.schema.json'));
      for (const id of readdirSync(changes).filter(id => /^CHG-\d{3,}$/.test(id)).sort()) checks.push(verifyChange(root, id, watch));
    }
  }
  if (scope === 'app' || scope === 'all') {
    const files = walk(root, sourceFile, undefined, watch);
    if (watch) for (const file of files) watch(file);
    const findings = commentFindings(root, files);
    checks.push({ name: 'comments', exitCode: findings.length ? 1 : 0, detail: { files: files.length, findings } });
  }
  watch?.(join(root, 'domain/domain.yaml'));
  watch?.(join(root, 'db/sql-contract.yaml'));
  if (scope === 'ddd' || scope === 'all' && existsSync(join(root, 'domain/domain.yaml'))) {
    const d = (await import('./packs/ddd.ts')).validateDomain(root, HARNESS);
    checks.push({ name: 'domain', exitCode: d.diagnostic.exit_code, detail: d.diagnostic });
  }
  if (scope === 'sql' || scope === 'all' && existsSync(join(root, 'db/sql-contract.yaml'))) {
    const d = (await import('./packs/sql.ts')).validateSqlContract(join(root, 'db/sql-contract.yaml'), undefined, HARNESS);
    checks.push({ name: 'sql-contract', exitCode: d.diagnostic.exit_code, detail: d.diagnostic });
  }
  if (scope === 'cloud' || scope === 'all') {
    const intents = walk(join(root, 'infra'), (p) => basename(p) === 'cloud-intent.yaml', undefined, watch);
    if (!intents.length && scope === 'cloud') checks.push({ name: 'cloud-intent', exitCode: 2, detail: 'No infra/**/cloud-intent.yaml' });
    for (const path of intents) {
      watch?.(path);
      watch?.(join(HARNESS, 'schemas/cloud-intent.schema.json'));
      const v = validateAgainstSchemaFile('cloud-intent.schema.json', readYamlFile(path), HARNESS);
      checks.push({ name: relative(root, path), exitCode: v.valid ? 0 : 1, detail: v.errors });
    }
  }
  const exitCode = Math.max(...checks.map((c) => c.exitCode));
  return { status: exitCode === 0 ? 'PASS' : exitCode === 1 ? 'FAIL' : 'BLOCKED', exitCode, checks };
}

function evaluateReviews(root: string, id: string, phase: string, printInputs: boolean) {
  if (!['spec', 'gate', 'visual'].includes(phase)) usage('Unknown evaluation phase: ' + phase);
  const run = readState(root, id);
  const dir = join(root, 'changes', id);
  const requestPath = join(dir, 'change.yaml');
  const raw = object(readYamlFile(requestPath));
  const paths = new Set([requestPath]);
  if (Array.isArray(raw.living_spec_refs)) {
    for (const ref of raw.living_spec_refs) paths.add(localFile(root, String(object(ref).path)));
  }
  const domain = join(root, 'domain/domain.yaml');
  if (existsSync(domain)) paths.add(domain);
  if (phase !== 'spec') {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    for (const file of files.split('\0')) {
      if (file && !file.startsWith('.forge/') && !file.startsWith('changes/')) paths.add(resolve(root, file));
    }
  }
  const digest = jcsSha256({ run: run.run_id, head: gitHead(root), phase,
    files: [...paths].sort().map((p) => {
      const st = lstatSync(p, { throwIfNoEntry: false });
      const value = st?.isSymbolicLink() ? readlinkSync(p) : st?.isFile() ? sha256File(p) : null;
      return [relative(root, p).split(sep).join('/'), st?.mode ?? null, value];
    }) });
  if (printInputs) return { inputs_sha256: digest, run_id: run.run_id };
  const stem = phase === 'spec' ? 'spec-reviewer' : phase === 'gate' ? 'gate-evaluator' : 'visual-reviewer';
  const roles = phase === 'visual' ? [stem] : run.risk_tier === 'tier-2' ? [stem + '-a', stem + '-b'] : [stem + '-a'];
  const findings: Finding[] = [];
  let blocked = false;
  const add = (code: string, message: string) => findings.push(finding(code, message, 'Refresh the independent review against the current inputs.', { engine: 'review-aggregator' }));
  if (phase === 'gate' && !run.coverage_complete) add('COVERAGE_INCOMPLETE', 'The ledger records incomplete acceptance coverage.');
  const covered = new Set<string>();
  for (const role of roles) {
    const file = join(dir, 'reviews', role + '.json');
    if (!existsSync(file)) { blocked = true; add('REVIEW_MISSING', relative(root, file)); continue; }
    const review = object(documentAt(root, file));
    if (review.role !== role || review.inputs_sha256 !== digest) {
      blocked = true; add('REVIEW_STALE', role + ' has a mismatched role or input digest.'); continue;
    }
    if (phase !== 'spec' && (typeof review.digest_before !== 'string' || !/^[0-9a-f]{64}$/.test(review.digest_before) || review.digest_before !== review.digest_after)) {
      blocked = true; add('REVIEW_INPUTS_CHANGED', role + ' has missing or mismatched worktree digests.'); continue;
    }
    if (review.verdict !== 'PASS') {
      if (review.verdict !== 'FAIL' && review.verdict !== 'NEEDS_FIX') blocked = true;
      add('REVIEW_NOT_PASSING', role + ' returned ' + String(review.verdict)); continue;
    }
    for (const [key, value] of Object.entries(object(review.perspectives ?? {}))) {
      if (typeof value === 'string' && value.trim() && !/^(?:FAIL|BLOCKED|NEEDS_FIX)\b/i.test(value)) covered.add(key);
      else add('PERSPECTIVE_FAILED', role + ' did not pass ' + key);
    }
  }
  if (phase !== 'visual') {
    const prefix = phase === 'spec' ? 'P' : 'G';
    for (let i = 1; i <= (phase === 'spec' ? 6 : 5); i++) {
      if (!covered.has(prefix + i)) add('PERSPECTIVE_MISSING', 'No passing evidence for ' + prefix + i);
    }
  }
  return makeDiagnostic('forge eval --phase ' + phase, 'eval', findings, root, blocked ? { status: 'BLOCKED' } : {});
}

async function dispatch(argv: string[], root: string, json: boolean): Promise<DaemonResponse> {
  const [command, ...args] = argv;
  const [sub, ...rest] = args;
  const send = (value: unknown) => result(value, json);
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      return json ? report({ help: HELP }) : report(HELP, 0, false);
    case '--version':
    case '-V': {
      const { version } = object(documentAt(HARNESS, 'package.json'));
      return json ? report({ version }) : report(version, 0, false);
    }
    case '--warmup':
      argumentsFor(args);
      await Promise.all([import('./overdrive/engine.ts'), import('./dashboard/server.ts'), import('./dashboard/render.ts'),
        import('./packs/ddd.ts'), import('./packs/sql.ts'), import('./packs/cloud.ts')]);
      return send({ status: 'PASS', node: process.version });
    case 'ping':
      argumentsFor(args);
      return report('pong', 0, false);
    case 'init': {
      const a = argumentsFor(args, { max: 1 });
      const target = resolve(root, a.pos[0] ?? '.');
      mkdirSync(target, { recursive: true });
      return send(await (await import('./overdrive/engine.ts')).initForgeRepo(target, HARNESS));
    }
    case 'build-fast': {
      argumentsFor(args);
      const native = buildNativeFastClient(HARNESS, join(root, '.forge/bin/forge-fast'));
      return report(native, native.built ? 0 : 2, json);
    }
    case 'daemon': {
      argumentsFor(rest);
      if (sub === 'start') return send({ running: true, socketPath: await ensureDaemonRunning(root, HARNESS) });
      if (sub !== 'stop' && sub !== 'status') usage('Expected daemon start, stop or status');
      const response = await queryDaemonOrFallback(root, { op: sub === 'stop' ? 'shutdown' : 'daemon-status' },
        async () => report({ running: false }, sub === 'stop' ? 0 : 2));
      if (response.stdout.trim() === 'bye') return send({ running: false });
      return response;
    }
    case 'batch': {
      const a = argumentsFor(args, { max: 1 });
      const cwd = realpathSync(resolve(root, a.pos[0] ?? '.'));
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > MAX_FRAME_BYTES) usage('Batch input exceeds the kernel frame limit');
        chunks.push(buffer);
      }
      const request = { op: 'batch', payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      return queryDaemonOrFallback(cwd, request, () => handleDaemonRequest(request, cwd));
    }
    case 'doctor': {
      const a = argumentsFor(args, { flags: ['isolation-preflight'] });
      return send(doctor(root, a.flag('isolation-preflight')));
    }
    case 'manifest': {
      if (sub !== 'sync') usage('Expected manifest sync');
      const a = argumentsFor(rest, { flags: ['check', 'force'] });
      return send(syncHostAdapters(root, HARNESS, { checkOnly: a.flag('check'), force: a.flag('force') }));
    }
    case 'plugin': {
      if (sub !== 'install') usage('Expected plugin install');
      const a = argumentsFor(rest, { repeated: ['only'], flags: ['dry-run', 'stage-only'] });
      const hosts = a.all('only').flatMap((s) => s.split(',').map((x) => x.trim()));
      return send(installPluginToHosts(HARNESS, hosts, a.flag('dry-run'), a.flag('stage-only')));
    }
    case 'overdrive': {
      const a = argumentsFor(args, { max: 1, repeated: ['check'], flags: ['irreversible', 'crosses-irreversible-door'],
        strings: ['goal', 'change', 'change-id', 'resume', 'playbook', 'kind', 'risk-tier', 'metric-target', 'merged-sha', 'change-request'] });
      const id = a.get('change') ?? a.get('change-id') ?? a.get('resume');
      if (id !== undefined) changeId(id);
      let goal: string | undefined = a.get('goal') ?? a.pos[0];
      if (!goal && id) goal = readState(root, id).exit_predicate?.summary;
      if (!goal) usage('Provide an Overdrive goal or --resume CHG-NNN');
      const checks = a.all('check');
      const { runOverdrive } = await import('./overdrive/engine.ts');
      return send(await runOverdrive(root, HARNESS, { goal, changeId: id, changeKind: a.get('kind') as WorkflowRun['change_kind'] | undefined,
        riskTier: a.get('risk-tier') as RiskTier | undefined, playbook: a.get('playbook'), checkCommands: checks.length ? checks : undefined,
        metricTarget: a.get('metric-target'), crossesIrreversibleDoor: a.flag('irreversible') || a.flag('crosses-irreversible-door'),
        mergedSha: a.get('merged-sha'), changeRequest: a.get('change-request') ? object(readYamlFile(resolve(root, a.need('change-request')))) : undefined }));
    }
    case 'unblock': {
      const a = argumentsFor(args, { max: 1, strings: ['change'], flags: ['reverify'] });
      return send(await (await import('./overdrive/engine.ts')).unblockWorkflow(root, changeId(a.get('change') ?? a.pos[0]), { reverify: a.flag('reverify') }));
    }
    case 'statechart':
      return dispatch(['domain', 'statechart', ...args], root, json);
    case 'domain': {
      const ddd = await import('./packs/ddd.ts');
      if (sub === 'statechart') {
        const a = argumentsFor(rest, { max: 1, strings: ['view', 'mutations', 'name', 'theorem'] });
        const path = localFile(root, a.pos[0] ?? usage('Missing statechart file'));
        const name = a.get('name') ?? basename(path, extname(path));
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) usage('Invalid statechart name');
        const r = await ddd.renderStatechart(path, { mutationsPath: a.get('mutations') && localFile(root, a.need('mutations')),
          viewPath: a.get('view') && localFile(root, a.need('view')), theorem: a.get('theorem') });
        return send({ ...r, ...ddd.writeStatechartEvidence(root, name, r) });
      }
      if (sub === 'lock') {
        const a = argumentsFor(rest, { flags: ['overdrive', 'governed'], strings: ['approver', 'approval-ref'] });
        if (a.flag('overdrive') && a.flag('governed')) usage('Choose one execution mode');
        return send(ddd.lockDomain(root, HARNESS, { overdrive: !a.flag('governed'), approver: a.get('approver'), approvalRef: a.get('approval-ref') }));
      }
      if (sub !== 'validate' && sub !== 'review') usage('Expected domain validate, review, lock or statechart');
      argumentsFor(rest);
      const validation = ddd.validateDomain(root, HARNESS);
      if (sub === 'review' && validation.contentSha256 && validation.diagnostic.exit_code === 0)
        return send(ddd.checkDomainReviews(root, validation.contentSha256));
      return send(validation.diagnostic);
    }
    case 'sql': {
      const a = argumentsFor(rest, { strings: ['contract', 'migrations', 'baseline-ref', ...(sub === 'verify' ? ['verifier'] : [])] });
      const contract = resolve(root, a.get('contract') ?? 'db/sql-contract.yaml');
      const migrations = a.get('migrations') && resolve(root, a.need('migrations'));
      const sql = await import('./packs/sql.ts');
      const opts = { baselineRef: a.get('baseline-ref') };
      if (sub === 'validate') return send(sql.validateSqlContract(contract, migrations, HARNESS, opts).diagnostic);
      if (sub === 'handoff') return send(sql.generateSqlHandoff(contract, migrations, HARNESS, opts));
      if (sub !== 'verify') usage('Expected sql validate, verify or handoff');
      return send(await sql.verifySqlMigrations(contract, migrations, HARNESS, { ...opts, verifierCommand: a.get('verifier') }));
    }
    case 'cloud': {
      if (sub !== 'plan' && sub !== 'validate') usage('Expected cloud plan or validate');
      const a = argumentsFor(rest, { strings: ['unit'], flags: ['write-workflow'] });
      return send(await (await import('./packs/cloud.ts')).planAndValidateCloud(root, HARNESS, { mode: sub, unit: a.get('unit'), writeWorkflow: a.flag('write-workflow') }));
    }
    case 'verify': {
      const a = argumentsFor(args, { strings: ['scope'] });
      return send(await verify(root, a.get('scope') ?? 'all'));
    }
    case 'eval': {
      const a = argumentsFor(args, { strings: ['phase', 'change'], flags: ['print-inputs'] });
      return send(evaluateReviews(root, changeId(a.need('change')), a.need('phase'), a.flag('print-inputs')));
    }
    case 'diagnose': {
      const a = argumentsFor(args, { max: 1, strings: ['change', 'gate', 'premise', 'probe'], flags: ['attack-premise'] });
      const attackPremise = a.flag('attack-premise') ? { changeId: changeId(a.need('change')), gateId: a.need('gate'), sharedPremise: a.need('premise'), probeCommand: a.need('probe') } : undefined;
      return send(await (await import('./overdrive/engine.ts')).runDiagnose(root, HARNESS, a.pos[0] ?? usage('Missing symptom'), { attackPremise }));
    }
    case 'interrogate': {
      const a = argumentsFor(args, { strings: ['findings', 'change'] });
      if (a.get('change')) readState(root, changeId(a.need('change')));
      const { runInterrogate } = await import('./overdrive/engine.ts');
      return send(await runInterrogate(root, HARNESS, arrayAt(root, a.need('findings'))));
    }
    case 'comment-sicko': {
      const a = argumentsFor(args, { max: Infinity });
      return send(makeDiagnostic('forge comment-sicko', 'eval', commentFindings(root, a.pos.length ? a.pos.map((p) => localFile(root, p)) : walk(root, sourceFile)), root));
    }
    case 'arena': {
      const a = argumentsFor(args, { max: 1, strings: ['candidates', 'change'] });
      const candidates = arrayAt(root, a.need('candidates')).map((v) => {
        if (typeof v.id !== 'string' || typeof v.checkCmd !== 'string') usage('Each candidate requires id and checkCmd strings');
        if (v.setupCmd !== undefined && typeof v.setupCmd !== 'string' || v.metricCmd !== undefined && typeof v.metricCmd !== 'string') usage('Invalid optional candidate command');
        return { id: v.id, checkCmd: v.checkCmd, setupCmd: v.setupCmd as string | undefined, metricCmd: v.metricCmd as string | undefined };
      });
      return send(await (await import('./overdrive/engine.ts')).runArena(root, a.pos[0] ?? usage('Missing arena question'), candidates, a.get('change')));
    }
    case 'hillclimb': {
      const a = argumentsFor(args, { strings: ['metric', 'min-runs'] });
      return send(await (await import('./overdrive/engine.ts')).runHillclimb(root, { metricCmd: a.need('metric'), minRuns: integer(a.get('min-runs'), '--min-runs', 1, Number.MAX_SAFE_INTEGER) }));
    }
    case 'ablate': {
      const a = argumentsFor(args, { strings: ['target', 'check'] });
      return send(await (await import('./overdrive/engine.ts')).runAblate(root, { target: a.need('target'), checkCmd: a.get('check') }));
    }
    case 'wfi': {
      const a = argumentsFor(rest, { max: 1, strings: ['payload'] });
      const actions = ['create', 'revise', 'audit', 'approve', 'apply', 'verify', 'reject', 'show'] as const;
      const action = actions.find((v) => v === sub) ?? usage('Expected wfi ' + actions.join(', '));
      const payload = a.get('payload') ? object(readYamlFile(resolve(root, a.need('payload')))) : {};
      if (a.pos[0] && payload.wfi_id !== undefined && a.pos[0] !== payload.wfi_id) usage('Conflicting WFI IDs');
      if (a.pos[0]) payload.wfi_id = a.pos[0];
      return send(await (await import('./overdrive/engine.ts')).manageWfi(root, HARNESS, action, payload));
    }
    case 'ketchup': {
      const a = argumentsFor(args, { max: 1, strings: ['change', 'reviewer-model', 'transcript'] });
      const audit = await (await import('./overdrive/engine.ts')).runKetchup(root, changeId(a.get('change') ?? a.pos[0]),
        { reviewerModel: a.get('reviewer-model'), transcriptPath: a.get('transcript') && resolve(root, a.need('transcript')) });
      return report(audit, audit.audit_status === 'GAP_DETECTED' ? 1 : audit.audit_status === 'UNAUDITED' ? 2 : 0, json);
    }
    case 'status':
    case 'dashboard': {
      const a = argumentsFor(args, command === 'status' ? {} : { strings: ['export', 'port'], flags: ['serve'] });
      if (a.flag('serve')) {
        if (a.get('export')) usage('Choose --export or --serve');
        const { startDashboardServer } = await import('./dashboard/server.ts');
        const server = await startDashboardServer(root, HARNESS, integer(a.get('port'), '--port', 0, 65535));
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });
        return json ? send({ url: server.url, bootstrapUrl: server.bootstrapUrl, port: server.port }) : report(server.bootstrapUrl, 0, false);
      }
      if (a.get('port')) usage('--port requires --serve');
      const { buildDashboardSnapshot, renderDashboardHtml } = await import('./dashboard/render.ts');
      const snapshot = buildDashboardSnapshot(root, HARNESS);
      if (!a.get('export')) return report(snapshot, snapshot.error ? 2 : 0, json);
      const path = resolve(root, a.need('export'));
      writeFileSync(path, renderDashboardHtml(snapshot, { surface: 'static' }));
      return send({ path, revision: snapshot.revision });
    }
    case 'verify-skill': {
      if (sub !== 'init') usage('Expected verify-skill init APP');
      const a = argumentsFor(rest, { max: 1 });
      return send(await (await import('./dashboard/server.ts')).initVerifyAppSkill(root, a.pos[0] ?? usage('Missing application name')));
    }
    default:
      usage('Unknown command ' + command + '. Run forge --help');
  }
}

const daemonChecks = new DaemonCheckCache();

/** Invoked in-process by the detached daemon. Its working directory is the socket's project. */
export async function handleDaemonRequest(request: DaemonRequest, root = process.cwd()): Promise<DaemonResponse> {
  try {
    if (request.op === 'batch') {
      // A session plan runs every check, even if a preceding request has a cached verdict.
      return await runKernelBatch(root, request.payload, async ({ op }) => {
        const args = op === 'sync-check' ? ['manifest', 'sync', '--check'] : [op];
        try {
          return await dispatch(args, root, true);
        } catch (err) {
          return errorResult(err, true);
        }
      });
    }
    if (request.op === 'ping') return report('pong', 0, false);
    const payload = request.payload === undefined ? {} : object(request.payload);
    if (request.op === 'hook') {
      const host = payload.host === 'claude' ? 'claude-code' : payload.host;
      const raw = typeof payload.stdin === 'string' ? payload.stdin : '';
      const verdict = evaluatePreToolHook(raw, { cwd: root, forceHost: HOST_IDS.includes(host as HostId) ? host as HostId : undefined });
      return { stdout: verdict.stdout, stderr: verdict.stderr, exitCode: verdict.exitCode };
    }
    const raw = payload.args ?? [];
    if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) usage('Expected a string array in payload.args');
    const args = raw.filter((v) => v !== '--json');
    switch (request.op) {
      case 'doctor':
        argumentsFor(args);
        return result(doctor(root, false), true);
      case 'sync-check':
        argumentsFor(args);
        return await daemonChecks.get(root, 'sync-check', watchInput => result(syncHostAdapters(root, HARNESS, {checkOnly: true, watchInput}), true));
      case 'verify':
        // Pack diagnostics may depend on Git refs or out-of-tree attestations.
        if (!args.length && !existsSync(join(root, 'domain/domain.yaml')) && !existsSync(join(root, 'db/sql-contract.yaml'))) {
          return await daemonChecks.get(root, 'verify', async watch => result(await verify(root, 'all', watch), true));
        }
        return await dispatch(['verify', ...args], root, true);
      case 'status':
        return await dispatch([request.op, ...args], root, true);
      default:
        usage('Unknown daemon operation: ' + request.op);
    }
  } catch (err) {
    return errorResult(err, true);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const json = argv.includes('--json');
  let response: DaemonResponse;
  try {
    response = await dispatch(argv.filter((v) => v !== '--json'), process.cwd(), json);
  } catch (err) {
    response = errorResult(err, json);
  }
  process.stdout.write(response.stdout);
  if (response.stderr) process.stderr.write(response.stderr);
  return response.exitCode;
}
