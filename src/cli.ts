import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { computeWorktreeStateDigest, worktreeFingerprint } from './ledger/worktree-digest.ts';
import { allowSingleVendorFallback, cleanHead, evaluatorIndependence, inVerificationCopy, rejectedReview, inCheckCheckout, reviewInputs, reviewerRoles, saveQualityReceipt, validPerspectiveReview } from './ledger/quality-evidence.ts';
import { modelFamily } from './pure/model-family.ts';
import { activePlan, effectiveChecks, revisePlan } from './ledger/adaptive-plan.ts';
import { staleMutants, unprovenCommands, uncoveredChanges, verifiedCalibration } from './ledger/gate-calibration.ts';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ForgeError, HOST_IDS, type HostId, type RiskTier, type WorkflowRun } from './contracts.ts';
import { buildNativeFastClient, ensureDaemonRunning, MAX_FRAME_BYTES, queryDaemonOrFallback, runKernelBatch, type DaemonRequest, type DaemonResponse } from './daemon/kernel-daemon.ts';
import { DaemonCheckCache } from './daemon/check-cache.ts';
import { activeHookLauncher, syncHostAdapters, installPluginToHosts } from './hostgen/sync.ts';
import { ledgerKeptElsewhere, publishAtCurrentEpoch, readState, verifyCommittedProjection, withChangeLock, writeStateAtomic } from './ledger/epoch-store.ts';
import { recordGateFailure } from './pure/transitions.ts';
import { jcsSha256 } from './pure/jcs.ts';
import { advancing, principlesAfter } from './overdrive/stopped-step.ts';
import { validateAgainstSchemaFile } from './pure/schema-validator.ts';
import { evaluatePreToolHook, globalHookCheck, runIsolationPreflight, scanAntiAlibi } from './security/hook-guard.ts';
import { activeWaiver, isScannableSource } from './security/anti-alibi.ts';
import { authenticatedReceipt, safeEnv, safeRepoOutputPath, runSandboxedCommand, tokenize, finding, gitHead, makeDiagnostic, readYamlFile, scrubSecrets, sha256File, walk, writeAtomic, type Diagnostic, type Finding } from './packs/support.ts';

const HARNESS = fileURLToPath(new URL('../', import.meta.url));
const HELP = [
  'Forge Harness 6.0  •  forge <command> [options] [--json]',
  'windows-path DIRECTORY  Print a short Windows launch path for a local directory',
  '',
  'init [directory]                      Install project adapters with the Node hook launcher',
  'build-fast                            Opt in to the C hook client (POSIX), then run manifest sync',
  'daemon start|stop|status              Manage the per-project warm kernel',
  'batch [directory]                     Evaluate ordered spec-baseline, spec-drift, sync-check, doctor, hook and verify operations',
  '                                      Each entry has an op. For hook, include the host event as payload and optionally host.',
  '                                      Returns ordered {exitCode, stdout, stderr} rows. Pre-tool warnings never fail the batch.',
  'doctor [--isolation-preflight] [--hygiene]  Check runtime, isolation or repository hygiene',
  'manifest sync [--check]               Generate or compare the four host adapters',
  'plugin install [--only HOST,...] [--dry-run] [--stage-only]',
  '',
  'hook pre|post|stop                     Run a host hook',
  'route "<request>" --workflow NAME [--path FILE]... [--json]  Check a workflow and select skills',
  'plan, change, reconcile, impact, worktree, retro, hotfix, ship, drift',
  'plan revise --change CHG-NNN --file FILE | plan show --change CHG-NNN',
  'gate-calibration                      Measure the mandatory gate mutants',
  'spec-baseline [--check]               Record or compare specification files',
  'overdrive <goal> --check CMD... [--change CHG-NNN] [--merged-sha SHA] [--max-review-wip N]',
  '                                      With N changes in READY_TO_SHIP, new non-hotfix work returns BACKPRESSURE',
  'overdrive --resume CHG-NNN            Continue the stored exit predicate',
  'unblock CHG-NNN --reverify            Recheck isolation and refresh a blocked grant',
  'verify [--scope all|app|ddd|sql|cloud] [--force]  Run sensors and optionally repeat the sandboxed tests',
  'verify --merged-sha SHA [--change CHG-NNN]  Run typecheck and unit smoke on the merge result',
  'eval --phase spec|gate|visual --change CHG-NNN --author-model ID [--evaluator-command CMD]... [--allow-model-cli --review-file FILE...] [--print-inputs]',
  'diagnose <symptom> [--attack-premise --change ID --gate ID --premise TEXT --probe CMD]',
  'prove-findings --findings FILE        Keep only the review findings that a local regression test reproduces',
  'fuzz [--target all|NAME|FILE] [--runs N] [--seed N] [--corpus DIR] [--save-corpus] [--replay-only] [--json]',
  'ui-pbt [--url URL | --dashboard] [--runs N] [--max-steps N] [--seed N] [--driver auto|cdp] [--emit-playwright FILE] [--json]',
  '                                      Optional --driver playwright-cli uses an installed @playwright/cli for control actions',
  'oracle run FILE [--runs N] [--max-steps N] [--seed N] [--json]',
  'oracle readme [FILE] [--json]',
  'oracle gaps FILE --mutations FILE [--runs N] [--max-steps N] [--seed N] [--json]',
  'check-comments [file ...]             Scan source comments for anti-alibi findings',
  'compare <question> --candidates FILE [--change CHG-NNN]  Run each candidate in its own copy and pick the winner',
  'measure --metric CMD [--min-runs N]   Repeat a measurement and report its median and range',
  'ablate --target FILE [--check CMD]',
  'wfi create|revise|audit|approve|apply|verify|reject|show [WFI-NNN] [--payload FILE]',
  'trail-audit CHG-NNN [--transcript FILE] [--reviewer-model NAME]  Audit the decision trail against evidence',
  '',
  'domain validate|review|lock           Validate and review domain/domain.yaml',
  'domain model-check SPEC [--mutations FILE] [--view FILE] [--name NAME] [--terminal S1,S2] [--state-var VAR]',
  '                                      --terminal checks AG EF Terminal; exhausted exploration is RESOURCE_EXHAUSTED',
  'domain codegen [--out DIR] [--check] [--allow-draft]  Generate pure transition modules from a locked graph',
  'domain audit-boundary [--domain-dir DIR] [--app-dir DIR] [--state-field NAME]  Audit domain purity and transitions',
  'adr record CHG-NNN --question TEXT --option ID:LABEL[:SUMMARY]... (--provisional ID | --irreversible)',
  'adr resolve CHG-NNN --id ADR-NNN --choice ID --by ACTOR    Record the human decision',
  'adr reconcile CHG-NNN --id ADR-NNN | adr list [CHG-NNN]   Close an applied override or list Mini-ADRs',
  'brief CHG-NNN [--out FILE]            Write the Japanese visual PR review brief',
  'sql validate|verify|observe|handoff [--contract FILE] [--migrations DIR] [--baseline-ref REF]',
  'sql verify [--verifier CMD]            Run the isolated target-engine verifier',
  'sql observe [--db FILE | --observer-cmd CMD | --observation-file FILE] [--since ISO]  Observe the database state read-only before any retry',
  'cloud plan|validate [--unit NAME] [--write-workflow]',
  'cloud preview|verify [--unit NAME] [--ci-run-id ID] [--stage preview|apply]  Import or check signed receipts',
  'cloud observe|verify [--unit NAME] [--observer-cmd CMD | --observation-file FILE]  Observe provider health and drift',
  'cloud apply --unit NAME --approval-ref REF --approved-by LOGIN  Authorize the previewed change in the <env>-apply job',
  'dashboard [--export FILE | --serve [--port N]]',
  'status                                Print the dashboard snapshot',
  'verify-skill init APP [--project]     Generate the verification skill and feature map',
  '--warmup                              Preload modules into the local compile cache',
  '--version, --help',
].join('\n');

// Stored receipts, decision phases and evidence paths keep the old words, so records of open changes stay valid.
const RENAMED_COMMANDS = new Map([
  ['arena', 'compare'],
  ['interrogate', 'prove-findings'],
  ['hillclimb', 'measure'],
  ['ketchup', 'trail-audit'],
  ['comment-sicko', 'check-comments'],
  ['statechart', 'domain model-check'],
  ['domain statechart', 'domain model-check'],
]);

function usage(message: string): never {
  throw new ForgeError('INVALID_ARGUMENT', 2, message);
}

type Definitions = NonNullable<ParseArgsConfig['options']>;
export function argumentsFor(args: string[], config: { strings?: string[]; flags?: string[]; repeated?: string[]; max?: number } = {}) {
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
  const path = realpathSync.native(resolve(root, file));
  if (path.split(sep).some(part => part.startsWith('.env'))) usage('Environment files cannot be used as input');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function arrayAt(root: string, file: string): Record<string, unknown>[] {
  const data = documentAt(root, file);
  if (!Array.isArray(data)) usage('Expected a JSON array in ' + file);
  return data.map(object);
}

function localFile(root: string, file: string): string {
  const real = realpathSync.native(resolve(root, file));
  const rel = relative(realpathSync.native(root), real);
  if (rel.split(sep).some(part => part.startsWith('.env')) || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !statSync(real).isFile()) usage('Expected a project file: ' + file);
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
  const principles = principlesAfter(err);
  const message = scrubSecrets(err instanceof Error ? err.message : String(err));
  const code = err instanceof ForgeError ? err.code : err instanceof Error && 'code' in err ? String(err.code) : 'COMMAND_FAILED';
  const exitCode = err instanceof ForgeError ? err.exitCode : 2;
  if (json) return report({ status: exitCode === 2 ? 'BLOCKED' : 'FAIL', code, message, exitCode, principles }, exitCode);
  return { exitCode, stdout: '', stderr: [message, ...(principles ?? []).map(p => `${p.name}: ${p.text}`)].join('\n') + '\n' };
}

function doctor(root: string, preflight: boolean) {
  if (preflight) {
    const check = runIsolationPreflight(root);
    return { ...check, activeHookLauncher: activeHookLauncher(root), exitCode: check.ok ? 0 : 2, status: check.ok ? 'PASS' : 'BLOCKED' };
  }
  const manifest = object(documentAt(HARNESS, 'forge-manifest.json'));
  const validation = validateAgainstSchemaFile('forge-manifest.schema.json', manifest, HARNESS);
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const supported = major >= 28 || major === 26 && (minor > 13 || minor === 13 && patch >= 1)
    || major === 24 && (minor > 22 || minor === 22 && patch >= 3);
  return { status: supported && validation.valid ? 'PASS' : 'BLOCKED', exitCode: supported && validation.valid ? 0 : 2,
    node: process.version, activeHookLauncher: activeHookLauncher(root), version: manifest.version, manifest_errors: validation.errors, project: root };
}

function addedLines(root: string, file: string): Set<number> | null {
  const options = {cwd: root, encoding: 'utf8' as const, maxBuffer: 16 * 1024 * 1024};
  const gitPath = relative(root, file);
  const base = gitHead(root);
  if (!base || !execFileSync('git', ['--literal-pathspecs', 'ls-files', '-z', '--', gitPath], options)) return null;
  const patch = execFileSync('git', ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--unified=0', base, '--', gitPath], options);
  const included = new Set<number>();
  for (const hunk of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]), count = Number(hunk[2] ?? 1);
    for (let line = start; line < start + count; line++) included.add(line);
  }
  return included;
}

const parsedComments = new Map<string,{text:string; hits:ReturnType<typeof scanAntiAlibi>}>();
function sourceComments(name: string, text: string) {
  const prior = parsedComments.get(name);
  if (prior?.text === text) return prior.hits;
  const hits = scanAntiAlibi(name,text);
  if (parsedComments.size >= 128) parsedComments.clear();
  if (text.length < 64 * 1024) parsedComments.set(name,{text,hits});
  return hits;
}

function commentFindings(root: string, files: string[], diff = false): Finding[] {
  const waivers = join(root, '.forge/waivers.json');
  const entries = existsSync(waivers) ? documentAt(root, waivers) : [];
  return files.flatMap(file => {
    const name = relative(root, file).split(sep).join('/');
    if (!isScannableSource(name)) return [];
    const changed = diff ? addedLines(root, file) : null;
    if (changed?.size === 0) return [];
    return sourceComments(name, readFileSync(file, 'utf8'))
      .filter(hit => (!changed || changed.has(hit.line)) && !activeWaiver(entries, name, hit, Date.now(), root))
      .map(hit => finding('ANTI_ALIBI', hit.rule + ': ' + hit.excerpt, 'Remove the suppression or cite its approved exception.', {
        engine: 'check-comments', file: name, line: hit.line,
      }));
  });
}

const sourceFile = isScannableSource;

type WatchInput = (path: string) => void;

/** The file is in HEAD, and the worktree has the same content. */
function committed(root: string, file: string) {
  try {
    execFileSync('git', ['cat-file', '-e', 'HEAD:./' + file], {cwd:root, stdio:'ignore'});
    execFileSync('git', ['diff', '--quiet', 'HEAD', '--', file], {cwd:root, stdio:'ignore'});
    return true;
  } catch { return false; }
}

/** Text is redacted before it becomes JSON: redaction of the JSON itself can remove a quotation mark. */
function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (!value || typeof value !== 'object') return value;
  // A field such as "password" is secret because of its name, whatever its value looks like.
  const named = (key: string) => scrubSecrets(key + '="placeholder"') !== scrubSecrets(key) + '="placeholder"';
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubSecrets(key), named(key) ? '[REDACTED]' : scrubValue(item)]));
}

async function verifyChange(root: string, id: string, projections: Map<string, WorkflowRun>, watch?: WatchInput) {
  const name = 'ledger:' + id;
  const dir = join(root, 'changes', id);
  try {
    for (const file of ['state.json', 'change.yaml', '.epochs', 'decisions.tsv', 'evidence']) watch?.(join(dir, file));
    if (ledgerKeptElsewhere(root, id)) {
      if (!committed(root, `changes/${id}/change.yaml`)) throw new Error('LEDGER_NOT_FOUND: ' + id + ' has neither a ledger nor an unchanged, committed declaration');
      return { name, exitCode: 0, detail: 'NOT_RECORDED_HERE: the ledger of this change stays in the clone that ran it' };
    }
    if (watch) {
      for (const file of readdirSync(join(dir, '.epochs'))) {
        if (/^epoch-\d+\.json$/.test(file)) watch(join(dir, '.epochs', file));
      }
    }
    const run = verifyCommittedProjection(root, id);
    if (run.plan_revision_sha256) {
      activePlan(root,run);
      const plans=join(dir,'evidence','plans');
      watch?.(plans);
      if(watch) for(const file of readdirSync(plans))watch(join(plans,file));
    }
    projections.set(id, run);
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
    watch?.(join(dir, 'assumptions.yaml'));
    const adrs = (await import('./overdrive/adr-brief.ts')).adrBlockers(root, HARNESS, id);
    if (adrs.length) throw new Error(adrs.join('; '));
    return { name, exitCode: 0, detail: {state: run.state, fencing_token: run.fencing_token, spec_refs: refs.length} };
  } catch (error) {
    return { name, exitCode: 1, detail: scrubSecrets(String(error)) };
  }
}

/** Two failures in a row stop the change, so the first one names the step that is missing. */
function uncalibratedDetail(root: string, commands: ReadonlySet<string>) {
  if (!existsSync(join(root,'.mutations'))) return 'UNCALIBRATED_GATE: the project has no .mutations. Add a row for each check command, commit it, then run forge gate-calibration.';
  try {
    const stale = staleMutants(root);
    if (stale.length) return 'UNCALIBRATED_GATE: STALE_MUTANT ' + stale.join(', ') + '. A human updates these rows of .mutations.';
    const unproven = unprovenCommands(root, commands);
    if (unproven.length) return 'UNCALIBRATED_GATE: no KILLED row of .mutations has a check_command equal to ' + unproven.map(command => JSON.stringify(scrubSecrets(command))).join(', ') + '.';
  } catch (error) { return 'UNCALIBRATED_GATE: .mutations is not readable: ' + scrubSecrets(error instanceof Error ? error.message : String(error)); }
  return 'UNCALIBRATED_GATE: run forge gate-calibration. An edit voids an earlier calibration.';
}

/** Information only, so a base commit that this clone does not have must not stop verify. */
function gateCoverage(root: string, base: string) {
  let uncovered: string[];
  try { uncovered = uncoveredChanges(root, base); }
  catch { return {uncovered:null, note:'The files changed since ' + base + ' could not be listed. A shallow clone, for example, does not have that commit.'}; }
  return {uncovered, note:uncovered.length ? 'No planted fault touches these changed files. The calibrated gate does not show that a test would catch a defect there.'
    : 'A planted fault touches every changed source file.'};
}

type TestRow = {name: string; gate_id: string; exitCode: number; detail: {command: string; exit_code: number; output_sha256: string}};

function reusableTestProof(root: string, run: WorkflowRun | undefined, head: string, digest: string, dependencies: string, calibration: NonNullable<ReturnType<typeof verifiedCalibration>>, commands: string[]) {
  const file = run ? join(root,'changes',run.change_id,'evidence/verify.json') : join(root,'.forge/evidence/last-verify.json');
  try {
    if (realpathSync.native(file) !== join(realpathSync.native(root), relative(root,file))) return;
    const receipt = JSON.parse(readFileSync(file,'utf8'));
    const {evidence_sha256,...body} = receipt;
    if (body.status !== 'PASS' || body.exitCode !== 0 || body.source_command !== 'verify' ||
        body.plan_revision_sha256 !== run?.plan_revision_sha256 || body.change_id !== run?.change_id || body.run_id !== run?.run_id || body.spec_baseline_sha256 !== run?.spec_baseline_sha256 ||
        body.exit_predicate_sha256 !== jcsSha256(run?.exit_predicate ?? null) || body.head_sha !== head || body.worktree_digest !== digest || body.dependency_digest !== dependencies || body.gate_calibration_verified !== true ||
        body.gate_calibration_sha256 !== calibration.hash || jcsSha256(body) !== evidence_sha256) return;
    const rows: TestRow[] = body.checks.filter((row: TestRow) => row.name === 'test');
    if (rows.length === commands.length && rows.every((row,i) => row.gate_id === calibration.commands.get(commands[i]) && row.exitCode === 0 &&
        row.detail.exit_code === 0 && row.detail.command === scrubSecrets(commands[i]) && /^[a-f0-9]{64}$/.test(row.detail.output_sha256))) return {rows, receipt};
  } catch { /* A missing or invalid proof requires fresh execution. */ }
}

async function verify(root: string, scope: string, watch?: WatchInput, id?: string, force = false) {
  if (!['all', 'app', 'ddd', 'sql', 'cloud'].includes(scope)) usage('Unknown verify scope: ' + scope);
  const checks: Array<{ name: string; gate_id?: string; exitCode: number; detail: unknown }> = [];
  let run: WorkflowRun | undefined;
  let initial: ReturnType<typeof worktreeFingerprint> | undefined;
  if (scope === 'all') {
    const dir = join(root,'changes');
    const ids = existsSync(dir) ? readdirSync(dir).filter(name => /^CHG-\d{3,}$/.test(name) && existsSync(join(dir,name,'state.json'))) : [];
    const projections = new Map<string, WorkflowRun>();
    const sync = globalHookCheck(root) ?? JSON.parse((await checkedHostSync(root)).stdout);
    checks.push({ name: 'manifest', exitCode: sync.ok ? 0 : 1, detail: sync });
    const changes = join(root, 'changes');
    watch?.(changes);
    if (existsSync(changes)) {
      for (const schema of ['workflow-ledger', 'change-request']) watch?.(join(HARNESS, 'schemas', schema + '.schema.json'));
      for (const id of readdirSync(changes).filter(id => /^CHG-\d{3,}$/.test(id)).sort()) checks.push(await verifyChange(root, id, projections, watch));
    }
    const selected = (name: string) => projections.get(name) ?? readState(root, name);
    const active = id ? [selected(changeId(id))] : ids.map(selected).filter(r => !['DELIVERED','RECONCILED'].includes(r.state));
    if (active.length > 1) usage('Select the change with --change CHG-NNN');
    run = active[0];
    if ((run?.consecutive_same_gate_failures ?? 0) >= 2) {
      throw new ForgeError('PREMISE_ATTACK_REQUIRED', 2, 'Run forge diagnose --attack-premise for gate ' + run!.last_failed_gate_id);
    }
  }
  if (scope === 'app' || scope === 'all') {
    watch?.(join(root, '.forge/waivers.json'));
    const files = walk(root, sourceFile, undefined, watch);
    if (watch) for (const file of files) watch(file);
    const findings = commentFindings(root, files);
    checks.push({ name: 'comments', exitCode: findings.length ? 1 : 0, detail: { files: files.length, findings } });
  }
  watch?.(join(root, 'domain/domain.yaml'));
  watch?.(join(root, 'db/sql-contract.yaml'));
  const codegen = await import('./packs/domain-codegen.ts');
  watch?.(join(root, codegen.CODEGEN_MANIFEST));
  watch?.(join(root, codegen.DEFAULT_CODEGEN_DIR));
  if (scope === 'ddd' || (scope === 'all' && (existsSync(join(root, 'domain/domain.yaml')) || codegen.hasDomainCodegen(root)))) {
    const d = (await import('./packs/ddd.ts')).validateDomain(root, HARNESS);
    checks.push({ name: 'domain', exitCode: d.diagnostic.exit_code, detail: d.diagnostic });
    if (codegen.hasDomainCodegen(root)) {
      const c = codegen.checkDomainCodegen(root, HARNESS, { allowDraft: true });
      const generated = join(root, c.out_dir);
      watch?.(generated);
      if (watch && existsSync(generated)) for (const file of walk(generated, p => p.endsWith('.ts'), undefined, watch)) watch(file);
      checks.push({ name: 'domain-codegen', exitCode: c.diagnostic.exit_code, detail: c.diagnostic });
    }
  }
  if (scope === 'sql' || scope === 'all' && existsSync(join(root, 'db/sql-contract.yaml'))) {
    const d = (await import('./packs/sql.ts')).validateSqlContract(join(root, 'db/sql-contract.yaml'), undefined, HARNESS);
    checks.push({ name: 'sql-contract', exitCode: d.diagnostic.exit_code, detail: d.diagnostic });
  }
  if (scope === 'cloud' || scope === 'all') {
    const intents = walk(join(root, 'infra'), (p) => basename(p) === 'cloud-intent.yaml', undefined, watch);
    if (!intents.length && scope === 'cloud') checks.push({ name: 'cloud-intent', exitCode: 2, detail: 'No infra/**/cloud-intent.yaml' });
    if (intents.length) {
      try {
        const head = cleanHead(root);
        const { planAndValidateCloud } = await import('./packs/cloud.ts');
        const result = await inCheckCheckout(root, head, new Set(), cwd =>
          planAndValidateCloud(cwd, HARNESS, { mode: 'validate' }));
        checks.push({ name: 'cloud', exitCode: result.diagnostic.exit_code, detail: result.diagnostic });
      } catch (error) {
        checks.push({ name: 'cloud', exitCode: 2, detail: scrubSecrets(String(error)) });
      }
    }
  }
  if (scope === 'all') {
    let calibrationHash: string | undefined;
    let prior: ReturnType<typeof reusableTestProof>;
    let cached: typeof prior;
    let head: string | null = null;
    let digest: string | null = null;
    let dependencies: string | null = null;
    try {
      const manifest = existsSync(join(root,'package.json')) ? object(documentAt(root,'package.json')) : {};
      const commands = new Set(effectiveChecks(root,run));
      const script = (manifest.scripts as Record<string,string> | undefined)?.test;
      if (typeof script === 'string') commands.add('npm test');
      try { initial = worktreeFingerprint(root,true); }
      catch (e) { if (!(e instanceof ForgeError && e.code === 'NOT_A_GIT_WORKTREE')) throw e; }
      const calibration = initial && verifiedCalibration(root,HARNESS,commands,initial);
      calibrationHash = calibration?.hash;
      checks.push({name:'gate-calibration',exitCode:calibrationHash ? 0 : 2, detail:calibrationHash ? 'PASS' : uncalibratedDetail(root,commands)});
      if (calibrationHash && run?.git_base_sha) {
        checks.push({name:'gate-coverage',exitCode:0,detail:gateCoverage(root, run.git_base_sha)});
      }
      const {meetsMetric} = await import('./overdrive/engine.ts');
      const metricCommand = run?.exit_predicate?.check_commands.at(-1);
      if (!initial?.dependencyDigest || initial.head === 'UNBORN') throw new ForgeError('VERIFY_INCOMPLETE',2,'Verification requires a Git worktree with a committed HEAD.');
      if (!calibration) throw new ForgeError('UNCALIBRATED_GATE',2,'Every acceptance command requires a calibrated gate.');
      if (!commands.size) throw new ForgeError('VERIFY_INCOMPLETE',2,'No project test or declared check commands.');
      head = initial.head;
      digest = initial.digest;
      const installed = dependencies = initial.dependencyDigest;
      const sameInputs = (cwd: string) => {
        const snapshot = worktreeFingerprint(cwd,true);
        return snapshot.digest === digest && snapshot.dependencyDigest === installed;
      };
      const fingerprint = initial;
      const currentProof = () => calibration !== undefined && checks.every(c => c.exitCode === 0)
        ? reusableTestProof(root,run,fingerprint.head,fingerprint.digest,installed,calibration,[...commands]) : undefined;
      cached = force ? undefined : currentProof();
      if (cached) {
        checks.push(...cached.rows);
      } else {
        const runChecks = async (cwd: string, inPlace: boolean) => {
          const checkCopy = () => {
            if (!inPlace && !sameInputs(cwd)) {
              throw new ForgeError('VERIFY_INCOMPLETE',2,'Verification copy differs from the fingerprinted worktree or dependencies.');
            }
          };
          for (const command of commands) {
            checkCopy();
            // As in the calibration, a check cannot write into its inputs. A test cache would otherwise change them.
            const res = await runSandboxedCommand(tokenize(command),{cwd,requireOsSandbox:true,isolatedInputs:true,readOnlyWorktree:true});
            checkCopy();
            const empty = /^(?:#|ℹ) tests 0\s*$/m.test(res.stdout);
            const passed = !res.exitCode && !res.timedOut && !empty && (!run?.exit_predicate?.metric_target ||
              metricCommand !== command || meetsMetric(res.stdout,run.exit_predicate.metric_target));
            checks.push({name:'test',gate_id:calibration.commands.get(command)!,exitCode:passed ? 0 : 1,detail:{command:scrubSecrets(command),
              exit_code:res.exitCode,stdout_sha256:jcsSha256(res.stdout),output_sha256:jcsSha256([res.stdout,res.stderr]),...(passed ? {} : {stderr:scrubSecrets(res.stderr).slice(-2048)})}});
          }
        };
        if (process.platform === 'darwin' && lstatSync(join(root,'.git')).isDirectory() && !fingerprint.testCache) {
          await runChecks(root, true);
        } else {
          await inVerificationCopy(root, head, cwd => runChecks(cwd, false));
        }
      }
      if ((!cached || checks.some(row => row.name === 'cloud')) && !sameInputs(root)) throw new ForgeError('VERIFY_INCOMPLETE',2,'Inputs changed during verification.');
      prior = force ? currentProof() : cached;
    } catch (error) {
      checks.push({name:'verification',exitCode:2,detail:error instanceof Error ? error.message : String(error)});
    }
    const exitCode = checks.some(row => row.exitCode === 1) ? 1 : Math.max(...checks.map(row=>row.exitCode));
    const failed = checks.find(check => check.exitCode !== 0);
    const gateId = failed?.gate_id ?? failed?.name;
    const calibrated = calibrationHash !== undefined;
    const save = () => saveQualityReceipt(root,run,'verify',{status:exitCode ? 'FAIL' : 'PASS',exitCode,checks,
      ...(gateId && {failed_gate_id:gateId}),
      code:!calibrated ? 'UNCALIBRATED_GATE' : exitCode ? 'VERIFY_INCOMPLETE' : 'VERIFIED',
      cached_test_execution:!!cached,exit_predicate_sha256:jcsSha256(run?.exit_predicate ?? null),gate_calibration_sha256:calibrationHash ?? null,gate_calibration_verified:calibrated,head_sha:head,worktree_digest:digest,dependency_digest:dependencies});
    const checked = run;
    if (prior && prior.receipt.cached_test_execution === !!cached && exitCode === 0 && !checked?.last_failed_gate_id &&
        JSON.stringify(prior.receipt.checks) === JSON.stringify(checks) &&
        (!checked || readState(root,checked.change_id).fencing_token === checked.fencing_token)) {
      return prior.receipt;
    }
    if (!checked) return save();
    if (!gateId && !checked.last_failed_gate_id) {
      return publishAtCurrentEpoch(root, checked.change_id, checked.fencing_token, save);
    }
    return withChangeLock(root, checked.change_id, () => {
      const current = readState(root, checked.change_id);
      if (current.fencing_token !== checked.fencing_token) throw new ForgeError('WORKFLOW_CHANGED',2,'Verification was superseded by another workflow update.');
      const receipt = save();
      if (gateId) {
        writeStateAtomic(root, checked.change_id, state => recordGateFailure(state, gateId, 'kernel',
          head ?? gitHead(root) ?? state.history.at(-1)!.git_sha, receipt.evidence_sha256));
      } else if (current.last_failed_gate_id) {
        writeStateAtomic(root, checked.change_id, state => {
          delete state.last_failed_gate_id;
          delete state.last_gate_failure;
          state.consecutive_same_gate_failures = 0;
          return state;
        });
      }
      return receipt;
    });
  }
  const exitCode = Math.max(...checks.map((c) => c.exitCode));
  return { status: exitCode === 0 ? 'PASS' : exitCode === 1 ? 'FAIL' : 'BLOCKED', exitCode, checks };
}

// Seatbelt and Node's permission model report a blocked write in these forms.
const BLOCKED_WRITE = /EPERM|Operation not permitted|EROFS|Read-only file system|FileSystemWrite/;

async function evaluateReviews(root: string, id: string, phase: string, printInputs: boolean, commands: string[],
                               authorModel?: string, allowModelCli = false, reviewFiles: string[] = []) {
  if (!['spec','gate','visual'].includes(phase)) usage('Unknown evaluation phase: '+phase);
  const run = readState(root,id);
  const {digest,files} = reviewInputs(root,run,phase);
  if (printInputs) return {inputs_sha256:digest,review_inputs_sha256:digest,run_id:run.run_id};
  const authorFamily = modelFamily(authorModel);
  if (!authorModel || !authorFamily) usage('Provide --author-model naming the implementation model (Anthropic, OpenAI or Google)');
  const head = phase === 'spec' ? gitHead(root) : cleanHead(root);
  if (!head) usage('Evaluation requires a committed project');
  const worktree = computeWorktreeStateDigest(root);
  const roles = reviewerRoles(run,phase);
  const evaluators: Record<string,unknown>[] = [];
  const name = 'eval-'+phase;
  const base = {phase,head_sha:head,review_inputs_sha256:digest,worktree_digest:worktree,author_model_id:authorModel,
    author_model_family:authorFamily,sandbox:{read_only_worktree:true,model_cli_access:allowModelCli}};
  // Invalidate any earlier result before launching a replacement evaluation.
  saveQualityReceipt(root,run,name,{...base,status:'BLOCKED',exitCode:2});
  if (commands.length && (commands.length !== roles.length || new Set(commands.map(c => JSON.stringify(tokenize(c)))).size !== roles.length)) {
    usage('Provide one distinct --evaluator-command for each required role');
  }
  if (allowModelCli && commands.length) usage('--allow-model-cli uses the built-in Codex evaluator');
  if (reviewFiles.length && !allowModelCli) usage('--review-file requires --allow-model-cli');
  const signers = new Set<string>();
  for (const [i,role] of roles.entries()) {
    let row: Record<string,unknown>;
    if (allowModelCli) {
      row = await inCheckCheckout(root,head,files,async cwd => {
        const before = computeWorktreeStateDigest(cwd);
        const {codexReview} = await import('./ledger/codex-review.ts');
        const review = await codexReview(root,cwd,run,phase,role,digest,authorFamily,files,reviewFiles);
        const after = computeWorktreeStateDigest(cwd);
        if (before !== after) throw new ForgeError('EVALUATOR_MUTATED_WORKTREE',2,role);
        return {...review,digest_before:before,digest_after:after};
      });
    } else if (commands.length) {
      row = await inCheckCheckout(root,head,files,async cwd => {
        const before = computeWorktreeStateDigest(cwd);
        // The checkout and the project are write-denied by the kernel, not merely compared afterwards.
        const res = await runSandboxedCommand(tokenize(commands[i]),{cwd,requireOsSandbox:true,readOnlyWorktree:true,
          denyWriteDirs:[root],env:safeEnv(tmpdir(),{FORGE_EVALUATOR_ROLE:role,
            FORGE_REVIEW_INPUTS_SHA256:digest,FORGE_CHANGE_ID:id,FORGE_EVAL_PHASE:phase,FORGE_AUTHOR_MODEL_FAMILY:authorFamily})});
        const after = computeWorktreeStateDigest(cwd);
        if (before !== after || res.exitCode && BLOCKED_WRITE.test(res.stderr)) throw new ForgeError('EVALUATOR_MUTATED_WORKTREE',2,role);
        if (res.exitCode || res.timedOut || res.truncated) throw new ForgeError('EVALUATOR_FAILED',2,role+' '+scrubSecrets(res.stderr).slice(-600));
        return {...object(JSON.parse(res.stdout)),digest_before:before,digest_after:after};
      });
    } else {
      const signed = authenticatedReceipt(root,role,join(root,'changes',id,'reviews',role+'.json'));
      if (!signed || signers.has(signed.signer)) throw new ForgeError('REVIEW_MISSING',2,role+' requires an isolated command or distinct signed review.');
      signers.add(signed.signer);
      row = signed.payload;
    }
    if (!validPerspectiveReview(row,role,phase,digest)) {
      // The rejected review stays in the receipt, so the author can answer every finding at once.
      saveQualityReceipt(root,run,name,{...base,status:'BLOCKED',exitCode:2,rejected:scrubValue(row)});
      throw new ForgeError('PERSPECTIVE_INCOMPLETE',2,role+' did not pass: '+rejectedReview(row,phase)+' The complete review is in changes/'+id+'/evidence/'+name+'.json.');
    }
    evaluators.push(row);
  }
  if (digest !== reviewInputs(root,run,phase).digest || worktree !== computeWorktreeStateDigest(root)) throw new ForgeError('REVIEW_INPUTS_CHANGED',2,phase);
  const independence = evaluatorIndependence(evaluators,authorFamily,allowSingleVendorFallback(root));
  if (commands.length) {
    for (const row of evaluators) {
      const {digest_before, digest_after, ...assessment} = row;
      const role = String(row.role);
      const signed = authenticatedReceipt(root,role,join(root,'changes',id,'reviews',role+'.json'));
      if (!signed || signers.has(signed.signer) || signed.digest !== jcsSha256({...assessment,repository:realpathSync.native(root)})) {
        throw new ForgeError('EVALUATOR_IDENTITY_UNVERIFIED',2,role+' requires a distinct signed attestation matching its review output.');
      }
      signers.add(signed.signer);
    }
  }
  return saveQualityReceipt(root,run,name,{...base,status:'PASS',exitCode:0,independence,evaluators});
}

async function dispatch(argv: string[], root: string, json: boolean): Promise<DaemonResponse> {
  if (process.platform === 'win32') root = realpathSync.native(root);
  const [command, ...args] = argv;
  const [sub, ...rest] = args;
  const send = (value: unknown) => result(value, json);
  const name = command === 'domain' ? 'domain ' + sub : command;
  const renamed = RENAMED_COMMANDS.get(name);
  if (renamed) usage(`forge ${name} is now forge ${renamed}`);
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
    case 'windows-path': {
      const a = argumentsFor(args, {max:1});
      const {windowsPath} = await import('./hostgen/windows-path.ts');
      const path = windowsPath(a.pos[0] ?? usage('Provide a directory'));
      return json ? report({path}) : report(path, 0, false);
    }
    case 'route': {
      const index = args.indexOf('--workflow');
      if (index >= 0 && (args[index + 1] ?? '-').startsWith('-')) args[index] = '--workflow=';
      const a = argumentsFor(args, {max:1, strings:['workflow'], repeated:['path']});
      const { route } = await import('./commands/route.ts');
      return send(route(root, a.pos[0] ?? '', a.all('path'), a.get('workflow')));
    }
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
      const cwd = realpathSync.native(resolve(root, a.pos[0] ?? '.'));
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
      const a = argumentsFor(args, { flags: ['isolation-preflight', 'hygiene'] });
      if (a.flag('hygiene')) {
        const { runRepositoryHygiene } = await import('./verification/hygiene.ts');
        const hygiene = runRepositoryHygiene(root, HARNESS);
        if (!a.flag('isolation-preflight')) return send(hygiene);
        const isolation = doctor(root, true);
        return send({ hygiene, isolation, exitCode: Math.max(hygiene.exitCode, isolation.exitCode),
          status: isolation.exitCode ? isolation.status : hygiene.status });
      }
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
    case 'hook': return (await import('./commands/lifecycle-hook.ts')).runHookCommand(root,args,HARNESS);
    case 'plan': {
      if ((sub === 'revise' || sub === 'show') && rest.includes('--change')) {
        const a = argumentsFor(rest,{strings:sub === 'show' ? ['change'] : ['change','file']});
        const id = changeId(a.need('change'));
        const request = sub === 'revise' ? documentAt(root,localFile(root,a.need('file'))) : null;
        const current = sub === 'revise' ? writeStateAtomic(root,id,run=>revisePlan(root,run,request)) : readState(root,id);
        const active = activePlan(root,current);
        return send({status:'PASS',change:id,revision:active?.selection.revision ?? 0,
          digest:current.plan_revision_sha256 ?? null,active,checks:effectiveChecks(root,current),
          verification:'NOT_EVALUATED',postdeploy:active?.postdeploy?.length?'PENDING':'NOT_REQUESTED'});
      }
      return send(await (await import('./commands/lifecycle.ts')).runLifecycle(command,args,root,HARNESS,argumentsFor));
    }
    case 'change': case 'reconcile': case 'impact': case 'worktree': case 'retro':
    case 'hotfix': case 'ship': case 'drift':
      return send(await (await import('./commands/lifecycle.ts')).runLifecycle(command,args,root,HARNESS,argumentsFor));
    case 'spec-baseline':
      return send((await import('./overdrive/spec-snapshot.ts')).specSnapshot(root,argumentsFor(args,{flags:['check']}).flag('check')));
    case 'gate-calibration': {
      argumentsFor(args);
      if (!existsSync(join(root,'.mutations'))) throw new ForgeError('MUTATION_CATALOG_REQUIRED',2,'Gate calibration requires the project catalog '+join(root,'.mutations'));
      const runner = join(HARNESS,'tests/mutations/run-mutations.ts');
      const child = spawnSync(process.execPath,[runner,'--root',root,'--write-receipt'],{cwd:HARNESS,encoding:'utf8',timeout:600000,maxBuffer:16*1024*1024});
      if (child.status !== 0) {
        const cause = /^AssertionError \[ERR_ASSERTION\]: ([\s\S]*?)\n    at /m.exec(child.stderr ?? '')?.[1] ?? child.error?.message ?? child.stderr;
        throw new ForgeError('CALIBRATION_FAILED',2,scrubSecrets(cause || 'the calibration stopped').slice(0,2048));
      }
      return send(JSON.parse(child.stdout));
    }
    case 'overdrive': {
      const a = argumentsFor(args, { max: 1, repeated: ['check'], flags: ['irreversible', 'crosses-irreversible-door'],
        strings: ['goal', 'change', 'change-id', 'resume', 'playbook', 'kind', 'risk-tier', 'metric-target', 'merged-sha', 'target-branch', 'change-request', 'max-review-wip'] });
      const id = a.get('change') ?? a.get('change-id') ?? a.get('resume');
      if (id !== undefined) changeId(id);
      const goal = (a.get('goal') ?? a.pos[0]) || await advancing(root, { id }, () =>
        (id && readState(root, id).exit_predicate?.summary) || usage('Provide an Overdrive goal or --resume CHG-NNN'));
      const checks = a.all('check');
      const { runOverdrive } = await import('./overdrive/engine.ts');
      const changeKind = a.get('kind') as WorkflowRun['change_kind'] | undefined;
      const changeRequest = a.get('change-request')
        ? await advancing(root, { id, kind: changeKind ?? 'feature' }, () => object(readYamlFile(resolve(root, a.need('change-request'))))) : undefined;
      return send(await runOverdrive(root, HARNESS, { goal, changeId: id, changeKind, changeRequest,
        riskTier: a.get('risk-tier') as RiskTier | undefined, playbook: a.get('playbook'), checkCommands: checks.length ? checks : undefined,
        metricTarget: a.get('metric-target'), crossesIrreversibleDoor: a.flag('irreversible') || a.flag('crosses-irreversible-door'),
        targetBranch:a.get('target-branch'), mergedSha: a.get('merged-sha'), maxReviewWip: integer(a.get('max-review-wip'), '--max-review-wip', 1, 100) }));
    }
    case 'unblock': {
      const a = argumentsFor(args, { max: 1, strings: ['change'], flags: ['reverify'] });
      return send(await (await import('./overdrive/engine.ts')).unblockWorkflow(root, changeId(a.get('change') ?? a.pos[0]), { reverify: a.flag('reverify') }));
    }
    case 'domain': {
      const ddd = await import('./packs/ddd.ts');
      if (sub === 'model-check') {
        const a = argumentsFor(rest, { max: 1, strings: ['view', 'mutations', 'name', 'theorem', 'terminal', 'state-var'] });
        const path = localFile(root, a.pos[0] ?? usage('Missing state machine file'));
        const name = a.get('name') ?? basename(path, extname(path));
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) usage('Invalid state machine name');
        const terminal = a.get('terminal')?.split(',').map(s => s.trim()).filter(Boolean);
        if (terminal?.length === 0) usage('--terminal expects comma-separated state names');
        const stateVar = a.get('state-var') ?? ddd.domainStateVar(root, name);
        if (stateVar !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(stateVar)) usage('--state-var expects a TLA+ variable name');
        const r = await ddd.renderStatechart(path, { mutationsPath: a.get('mutations') && localFile(root, a.need('mutations')),
          viewPath: a.get('view') && localFile(root, a.need('view')), theorem: a.get('theorem'), terminalStates: terminal ?? ddd.domainTerminalStates(root, name), stateVar });
        return send(ddd.attestedStatechart(r) ? { ...r, ...ddd.writeStatechartEvidence(root, name, r) } : r);
      }
      if (sub === 'lock') {
        const a = argumentsFor(rest, { flags: ['overdrive', 'governed'], strings: ['approver', 'approval-ref'] });
        if (a.flag('overdrive') && a.flag('governed')) usage('Choose one execution mode');
        return send(ddd.lockDomain(root, HARNESS, { overdrive: !a.flag('governed'), approver: a.get('approver'), approvalRef: a.get('approval-ref') }));
      }
      if (sub === 'codegen') {
        const a = argumentsFor(rest, { strings: ['out'], flags: ['check', 'allow-draft'] });
        return send((await import('./packs/domain-codegen.ts')).runDomainCodegen(root, HARNESS, { outDir: a.get('out'), check: a.flag('check'), allowDraft: a.flag('allow-draft') }));
      }
      if (sub === 'audit-boundary') {
        const a = argumentsFor(rest, { strings: ['domain-dir', 'app-dir', 'state-field'] });
        return send((await import('./packs/domain-codegen.ts')).auditDomainBoundary(root, HARNESS, { domainDir: a.get('domain-dir'), appDir: a.get('app-dir'), stateField: a.get('state-field') }));
      }
      if (sub !== 'validate' && sub !== 'review') usage('Expected domain validate, review, lock, model-check, codegen or audit-boundary');
      argumentsFor(rest);
      const validation = ddd.validateDomain(root, HARNESS);
      if (sub === 'review' && validation.contentSha256 && validation.diagnostic.exit_code === 0)
        return send(ddd.checkDomainReviews(root, validation.contentSha256));
      return send(validation.diagnostic);
    }
    case 'adr': {
      const adr = await import('./overdrive/adr-brief.ts');
      if (sub === 'record') {
        const a = argumentsFor(rest, { max: 1, strings: ['question', 'provisional', 'context', 'blast-radius'], repeated: ['option'], flags: ['irreversible'] });
        return send(adr.recordAdr(root, HARNESS, changeId(a.pos[0]), { question: a.need('question'), options: a.all('option').map(adr.parseAdrOption),
          provisional: a.get('provisional'), context: a.get('context'), irreversible: a.flag('irreversible'),
          blastRadius: (a.get('blast-radius') ?? '').split(',').map(s => s.trim()).filter(Boolean) }));
      }
      if (sub === 'resolve') {
        const a = argumentsFor(rest, { max: 1, strings: ['id', 'choice', 'by'] });
        return send(adr.resolveAdr(root, HARNESS, changeId(a.pos[0]), a.need('id'), a.need('choice'), a.need('by')));
      }
      if (sub === 'reconcile') {
        const a = argumentsFor(rest, { max: 1, strings: ['id'] });
        return send(adr.reconcileAdr(root, HARNESS, changeId(a.pos[0]), a.need('id')));
      }
      if (sub !== 'list') usage('Expected adr record, resolve, reconcile or list');
      const a = argumentsFor(rest, { max: 1 });
      return send(adr.listAdrs(root, HARNESS, a.pos[0] === undefined ? undefined : changeId(a.pos[0])));
    }
    case 'brief': {
      const a = argumentsFor(args, { max: 1, strings: ['out'] });
      return send((await import('./overdrive/adr-brief.ts')).writeBrief(root, HARNESS, changeId(a.pos[0]), a.get('out')));
    }
    case 'sql': {
      const a = argumentsFor(rest, { strings: ['contract', 'migrations', 'baseline-ref', ...(sub === 'verify' ? ['verifier'] : sub === 'observe' ? ['observer', 'observer-cmd', 'db', 'observation-file', 'since'] : [])] });
      const contract = resolve(root, a.get('contract') ?? 'db/sql-contract.yaml');
      const migrations = a.get('migrations') && resolve(root, a.need('migrations'));
      const sql = await import('./packs/sql.ts');
      const opts = { baselineRef: a.get('baseline-ref') };
      if (sub === 'validate') return send(sql.validateSqlContract(contract, migrations, HARNESS, opts).diagnostic);
      if (sub === 'handoff') return send(sql.generateSqlHandoff(contract, migrations, HARNESS, opts));
      if (sub === 'observe') return send(await sql.observeSqlState(contract, migrations, HARNESS, { ...opts, observerCommand: a.get('observer-cmd') ?? a.get('observer'), db: a.get('db'), minObservedAt: a.get('since'), observationFile: a.get('observation-file') }));
      if (sub !== 'verify') usage('Expected sql validate, verify, observe or handoff');
      return send(await sql.verifySqlMigrations(contract, migrations, HARNESS, { ...opts, verifierCommand: a.get('verifier') }));
    }
    case 'cloud': {
      const cloud = await import('./packs/cloud.ts');
      if (sub === 'preview' || sub === 'apply' || sub === 'observe' || sub === 'verify') {
        const a = argumentsFor(rest, { strings: ['unit', 'ci-run-id', 'stage', 'repository', 'approval-ref', 'approved-by', ...(sub === 'observe' || sub === 'verify' ? ['observer-cmd', 'observation-file'] : [])] });
        const stage = a.get('stage');
        if (stage !== undefined && stage !== 'preview' && stage !== 'apply') usage('Expected --stage preview or apply');
        return send(await cloud.runCloudStage(root, HARNESS, sub, { unit: a.get('unit'), ciRunId: a.get('ci-run-id'), ciStage: stage,
          ciRepository: a.get('repository'), approvalRef: a.get('approval-ref'), approvedBy: a.get('approved-by'),
          observerCommand: a.get('observer-cmd'), observationFile: a.get('observation-file') }));
      }
      if (sub !== 'plan' && sub !== 'validate') usage('Expected cloud plan, validate, preview, apply, observe or verify');
      const a = argumentsFor(rest, { strings: ['unit'], flags: ['write-workflow'] });
      return send(await cloud.planAndValidateCloud(root, HARNESS, { mode: sub, unit: a.get('unit'), writeWorkflow: a.flag('write-workflow') }));
    }
    case 'verify': {
      const a = argumentsFor(args, { strings: ['scope','change','merged-sha'], flags:['force'] });
      if (a.get('merged-sha') !== undefined) {
        const ids = a.get('change') ? [changeId(a.need('change'))] : readdirSync(join(root,'changes')).filter(id =>
          /^CHG-\d{3,}$/.test(id) && existsSync(join(root,'changes',id,'state.json')) &&
          !['DELIVERED','RECONCILED'].includes(readState(root,id).state));
        if (ids.length !== 1) usage('Select the change with --change CHG-NNN');
        return send(await (await import('./overdrive/engine.ts')).reverifyMergedTree(root,readState(root,ids[0]),a.need('merged-sha')));
      }
      return send(await verify(root, a.get('scope') ?? 'all',undefined,a.get('change') && changeId(a.need('change')),a.flag('force')));
    }
    case 'eval': {
      const a = argumentsFor(args, { strings: ['phase', 'change', 'author-model'], flags: ['print-inputs', 'allow-model-cli'],repeated:['evaluator-command','review-file'] });
      return send(await evaluateReviews(root, changeId(a.need('change')), a.need('phase'), a.flag('print-inputs'),a.all('evaluator-command'),
        a.get('author-model'), a.flag('allow-model-cli'),a.all('review-file')));
    }
    case 'diagnose': {
      const a = argumentsFor(args, { max: 1, strings: ['change', 'gate', 'premise', 'probe'], flags: ['attack-premise'] });
      const attackPremise = a.flag('attack-premise') ? { changeId: changeId(a.need('change')), gateId: a.need('gate'), sharedPremise: a.need('premise'), probeCommand: a.need('probe') } : undefined;
      const { runDiagnose } = await import('./overdrive/engine.ts');
      return send(await advancing(root, { id: attackPremise?.changeId, recovery: true }, () => runDiagnose(root, HARNESS, a.pos[0] ?? usage('Missing symptom'), { attackPremise })));
    }
    case 'prove-findings': {
      const a = argumentsFor(args, { strings: ['findings', 'change'] });
      const run = a.get('change') ? readState(root,changeId(a.need('change'))) : undefined;
      const before = run && computeWorktreeStateDigest(root);
      const { runInterrogate } = await import('./overdrive/engine.ts');
      const diagnostic = await runInterrogate(root, HARNESS, arrayAt(root, a.need('findings')));
      if (!run) return send(diagnostic);
      if (before !== computeWorktreeStateDigest(root)) throw new ForgeError('REVIEW_INPUTS_CHANGED',2,'prove-findings');
      return send(saveQualityReceipt(root,run,'interrogate',{...diagnostic,head_sha:gitHead(root),worktree_digest:before}));
    }
    case 'fuzz': {
      const a = argumentsFor(args, { strings: ['target', 'runs', 'seed', 'corpus'], flags: ['save-corpus', 'replay-only'] });
      const name = a.get('target') ?? 'all';
      const runs = integer(a.get('runs'), '--runs', 1, 100000);
      const seed = integer(a.get('seed'), '--seed', 0, 0xffffffff);
      if (a.get('corpus') === '') usage('Missing --corpus directory');
      const { loadFuzzTargets, runFuzzSuite } = await import('./verification/fuzzer.ts');
      const { BUILTIN_FUZZ_TARGETS, listBuiltinFuzzTargets } = await import('./verification/fuzz-targets.ts');
      const builtin = BUILTIN_FUZZ_TARGETS.get(name);
      const targets = name === 'all' ? listBuiltinFuzzTargets() : builtin ? [builtin] :
        /\.(ts|mjs)$/.test(name) ? await loadFuzzTargets(root, name) : usage('Unknown fuzz target: ' + name);
      return send(await runFuzzSuite(targets, { repoRoot: root, runs, seed, corpusDir: a.get('corpus'),
        saveCorpus: a.flag('save-corpus'), replayOnly: a.flag('replay-only') }));
    }
    case 'ui-pbt': {
      const a = argumentsFor(args, { strings: ['url', 'runs', 'max-steps', 'seed', 'driver', 'emit-playwright'], flags: ['dashboard'] });
      const url = a.get('url');
      if ((url !== undefined) === a.flag('dashboard')) usage('Specify exactly one of --url or --dashboard');
      if (url !== undefined && (!/^https?:\/\//i.test(url) || !URL.canParse(url))) usage('Expected an HTTP or HTTPS URL');
      const mode = a.get('driver') ?? 'auto';
      if (!['auto', 'cdp', 'playwright-cli'].includes(mode)) usage('Expected --driver auto, cdp or playwright-cli');
      const output = a.get('emit-playwright');
      const path = output && safeRepoOutputPath(root, output);
      if (output !== undefined && (!path || (existsSync(path) && !statSync(path).isFile()))) usage('Expected a project file for --emit-playwright');
      const opts = {
        runs: integer(a.get('runs'), '--runs', 1, 100000),
        maxSteps: integer(a.get('max-steps'), '--max-steps', 1, 100000),
        seed: integer(a.get('seed'), '--seed', 0, 0xffffffff),
        playwrightCli: mode === 'playwright-cli',
      };
      const { createCdpUiDriver, exploreDashboardUi, exploreUiProperties } = await import('./packs/ui-pbt.ts');
      async function exploreUrl(url: string) {
        const driver = await createCdpUiDriver({ playwrightCli: opts.playwrightCli });
        try { return await exploreUiProperties({ ...opts, driver, url }); }
        finally { await driver.close(); }
      }
      const result = url ? await exploreUrl(url) : await exploreDashboardUi(root, HARNESS, opts);
      if (path && result.status === 'FAIL') {
        mkdirSync(dirname(path), { recursive: true });
        writeAtomic(path, result.witness.playwrightCode);
      }
      return send(result);
    }
    case 'oracle': {
      const { runOracleFile, runOracleGaps, runReadmeSpecs } = await import('./packs/oracle.ts');
      if (sub === 'readme') return send(await runReadmeSpecs(root, argumentsFor(rest, { max: 1 }).pos[0]));
      if (sub !== 'run' && sub !== 'gaps') usage('Expected oracle run, readme or gaps');
      const strings = ['runs', 'max-steps', 'seed'];
      if (sub === 'gaps') strings.push('mutations');
      const a = argumentsFor(rest, { max: 1, strings });
      const specPath = a.pos[0] || usage('Provide an oracle spec file');
      const options = {
        runs: integer(a.get('runs'), '--runs', 1, 100000),
        maxSteps: integer(a.get('max-steps'), '--max-steps', 1, 100000),
        seed: integer(a.get('seed'), '--seed', 0, 0xffffffff),
      };
      if (sub === 'gaps') return send(await runOracleGaps({ repoRoot: root, specPath, mutationsPath: a.need('mutations'), ...options }));
      return send(await runOracleFile(root, specPath, options));
    }
    case 'check-comments': {
      const a = argumentsFor(args, { flags: ['diff'], max: Infinity });
      const files = a.pos.length ? a.pos.map(p => localFile(root, p)) : walk(root, sourceFile);
      return send(makeDiagnostic('forge check-comments', 'eval', commentFindings(root, files, a.flag('diff')), root));
    }
    case 'compare': {
      const a = argumentsFor(args, { max: 1, strings: ['candidates', 'change'] });
      const candidates = arrayAt(root, a.need('candidates')).map((v) => {
        if (typeof v.id !== 'string' || typeof v.checkCmd !== 'string') usage('Each candidate requires id and checkCmd strings');
        if (v.setupCmd !== undefined && typeof v.setupCmd !== 'string' || v.metricCmd !== undefined && typeof v.metricCmd !== 'string') usage('Invalid optional candidate command');
        return { id: v.id, checkCmd: v.checkCmd, setupCmd: v.setupCmd as string | undefined, metricCmd: v.metricCmd as string | undefined };
      });
      return send(await (await import('./overdrive/engine.ts')).runArena(root, a.pos[0] ?? usage('Missing question to compare'), candidates, a.get('change')));
    }
    case 'measure': {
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
    case 'trail-audit': {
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
      const a = argumentsFor(rest, { max: 1, flags: ['project'] });
      return send(await (await import('./dashboard/server.ts')).initVerifyAppSkill(root, a.pos[0] ?? usage('Missing application name'), a.flag('project')));
    }
    default:
      usage('Unknown command ' + command + '. Run forge --help');
  }
}

const daemonChecks = new DaemonCheckCache();
function checkedHostSync(root: string) {
  return daemonChecks.get(root, 'sync-check', watchInput => result(syncHostAdapters(root, HARNESS, {checkOnly:true, watchInput}), true));
}

/** Invoked in-process by the detached daemon. Its working directory is the socket's project. */
export async function handleDaemonRequest(request: DaemonRequest, root = process.cwd()): Promise<DaemonResponse> {
  try {
    if (request.op === 'batch') {
      return await runKernelBatch(root, request.payload, entry => handleDaemonRequest(entry, root));
    }
    if (request.op === 'ping') return report('pong', 0, false);
    const payload = request.payload === undefined ? {} : object(request.payload);
    if (request.op === 'hook') {
      const host = payload.host === 'claude' ? 'claude-code' : payload.host;
      const raw = typeof payload.stdin === 'string' ? payload.stdin : '';
      const verdict = evaluatePreToolHook(raw, { record:true, cwd: root, forceHost: HOST_IDS.includes(host as HostId) ? host as HostId : undefined });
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
        return await checkedHostSync(root);
      case 'spec-baseline':
        return await dispatch(['spec-baseline', ...args], root, true);
      case 'spec-drift':
        return await dispatch(['spec-baseline', '--check', ...args], root, true);
      case 'verify':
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
