import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { regularFileDigest, worktreeFingerprint } from './worktree-digest.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { isScannableSource } from '../security/anti-alibi.ts';

export interface CalibrationMutant {
  id: string;
  gate_id: string;
  check_command?: string;
  failure_marker?: string;
  path: string;
  find: string;
  replace: string;
  test: string;
  title: string;
  expected: 'KILLED' | 'INVALID_MUTANT';
}

export interface MutationTrial {
  id: string;
  executed_command?: string;
  classification: 'KILLED' | 'SURVIVED' | 'INVALID_MUTANT';
  exit: number;
  baseline_output_sha256: string;
  mutant_output_sha256: string;
}

const HARNESS = resolve(import.meta.dirname, '../..');

// The Harness's own catalog must cover every one of its gates. Any other project names its
// gates freely, and each gate's inputs are the files its mutants plant into.
const gateSources: Record<string, string[]> = {
  'typecheck': ['tsconfig.json'],
  'state-transitions': ['src/pure/transitions.ts'],
  'hook-guard': ['src/security/hook-guard.ts', 'src/security/shell-reader.ts'],
  'diff-guard': ['src/security/diff-guard.ts', 'src/security/test-syntax.ts', 'src/security/hook-guard.ts', 'src/security/anti-alibi.ts'],
  'config-protection': ['src/security/hook-guard.ts', 'src/security/shell-reader.ts', 'src/packs/stacks.ts', 'schemas/forge-config.schema.json'],
  'git-hook-bypass': ['src/security/hook-guard.ts', 'src/security/shell-reader.ts', 'src/packs/stacks.ts'],
  'stop-hook': ['src/security/plankton-hook.ts', 'src/ledger/worktree-digest.ts'],
  'ledger': ['src/ledger/epoch-store.ts', 'src/ledger/worktree-digest.ts', 'src/ledger/git-head.ts'],
  'fuzz-engine': ['src/verification/fuzzer.ts', 'src/verification/fuzz-targets.ts', 'src/cli.ts'],
  'oracle-verification': ['src/packs/oracle.ts', 'src/cli.ts'],
  'ui-property-testing': ['src/packs/ui-pbt.ts', 'src/cli.ts'],
  'routing': ['src/pure/route.ts', 'src/commands/route.ts', 'src/cli.ts', 'bin/forge.mjs', 'src/packs/stacks.ts', 'src/hostgen/sync.ts', 'tests/fixtures/route-cases.jsonl'],
  'repository-hygiene': ['src/verification/hygiene.ts', 'src/cli.ts', 'src/packs/stacks.ts'],
  'stack-config': ['src/packs/stacks.ts', 'schemas/forge-config.schema.json', 'src/pure/schema-validator.ts'],
  'sql-expand-contract': ['src/packs/sql.ts'],
  'ddd-statechart': ['src/packs/ddd.ts'],
  'anti-alibi': ['src/security/anti-alibi.ts', 'src/security/hook-guard.ts', 'src/security/shell-reader.ts', 'src/security/waiver-review.ts', 'src/pure/human-approver.ts', 'src/packs/support.ts'],
  'native-launcher': ['native/forge-fast.c', 'bin/forge-hook.mjs'],
  'host-registration': ['src/hostgen/sync.ts', 'src/overdrive/engine.ts'],
  'overdrive-evidence': ['src/ledger/adaptive-plan.ts', 'src/packs/support.ts', 'src/packs/cloud.ts', 'src/packs/action-pins.json', 'src/ledger/worktree-digest.ts', 'src/ledger/git-head.ts', 'src/ledger/quality-evidence.ts', 'src/overdrive/engine.ts', 'src/cli.ts', 'src/pure/transitions.ts'],
};
const PROJECT_FILE = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;
const CONTROL_PLANE = /^(?:changes|node_modules)\//;

/** A mutant may only name a project-relative file outside the control plane. */
export function calibrationPath(path: unknown): path is string {
  return typeof path === 'string' && PROJECT_FILE.test(path) && !CONTROL_PLANE.test(path);
}

/** Named gates with a focused TAP trial grant no authority to run their label as a command. */
export function acceptanceCommand(m: CalibrationMutant, selected?: string): string | undefined {
  if (m.check_command) return m.check_command;
  if (selected === m.gate_id) return selected;
  if (!/\.test\.(?:ts|mts|js|mjs|cjs)$/.test(m.test) || /[\s/]/.test(m.gate_id)) return m.gate_id;
  return undefined;
}

/** The required commands for which no planted fault proves that they can fail. */
export function unprovenCommands(root: string, required: ReadonlySet<string>): string[] {
  const proven = new Set(mutationCatalog(root).filter(m => m.expected === 'KILLED')
    .map(m => acceptanceCommand(m, required.has(m.gate_id) ? m.gate_id : undefined)));
  return [...required].filter(command => !proven.has(command));
}

export function mutationCatalog(root: string): CalibrationMutant[] {
  return readFileSync(projectFile(root, '.mutations'), 'utf8').split('\n').filter(line => line.trim()).flatMap(line => {
    const row: CalibrationMutant & {win32?: Pick<CalibrationMutant,'id'|'path'|'find'|'replace'|'title'> | null} = JSON.parse(line);
    if (process.platform !== 'win32' || row.win32 === undefined) return [row];
    // null drops a POSIX-only mutant. An object is the Windows variant with the same gate, test, command and expected outcome.
    if (row.win32 === null) return [];
    const {id, path, find, replace, title} = row.win32;
    return [{...row, id, path, find, replace, title}];
  });
}

/** A refactoring that moves code leaves the text of a mutant behind. Name each one, because it stops every change. */
export function staleMutants(root: string, catalog = mutationCatalog(root)): string[] {
  return catalog.filter(m => {
    try { return readFileSync(projectFile(root, m.path), 'utf8').split(m.find).length !== 2; }
    catch { return true; }
  }).map(m => m.id + ' (' + m.path + ')');
}

/** Changed source files that no planted fault touches. A calibrated command says nothing about them. */
export function uncoveredChanges(root: string, base: string): string[] {
  const covered = new Set(mutationCatalog(root).filter(m => m.expected === 'KILLED').flatMap(m => [m.path, m.test]));
  const git = (...args: string[]) => execFileSync('git', args, {cwd:root, encoding:'utf8', maxBuffer:64 * 1024 * 1024, stdio:['ignore', 'pipe', 'ignore']}).split('\0');
  const changed = new Set([...git('diff', '--name-only', '--diff-filter=d', '-z', '--relative', base), ...git('ls-files', '--others', '--exclude-standard', '-z')]);
  return [...changed].filter(file => file && isScannableSource(file) && !covered.has(file) &&
    !/(?:^|\/)(?:changes|tests?|__tests__|dist|build|node_modules)\/|[._-](?:test|spec)\.[^/]+$/.test(file)).sort();
}

function projectFile(root: string, path: string) {
  if (!calibrationPath(path) && path !== '.mutations') throw new Error('Invalid calibration path ' + path);
  const base = realpathSync.native(root);
  const file = realpathSync.native(join(base, path));
  if (file !== join(base, path)) throw new Error('Calibration path escapes the project: ' + path);
  return file;
}

/** Both writer and consumer derive expected gate membership from the project's own catalog. */
export function mutationResults(root: string, trials: MutationTrial[], harness = HARNESS, harnessProfile = realpathSync.native(root) === realpathSync.native(harness)) {
  const hashes = new Map<string,string>();
  const hashFile = (file: string) => {
    if (!hashes.has(file)) {
      const bytes = readFileSync(file);
      hashes.set(file,sha256Hex(bytes));
    }
    return hashes.get(file)!;
  };
  const hashInputs = (paths: string[]) => jcsSha256([...new Set(paths)].sort().map(path => [path,hashFile(projectFile(root,path))]));
  const catalog = mutationCatalog(root);
  const ids = new Set(catalog.map(m => m.id));
  if (!catalog.length || ids.size !== catalog.length || trials.length !== catalog.length ||
      new Set(trials.map(t => t.id)).size !== ids.size ||
      catalog.some(m => typeof m.gate_id !== 'string' || !m.gate_id ||
        m.check_command !== undefined && (typeof m.check_command !== 'string' || !m.check_command.trim()) || !calibrationPath(m.path) || !calibrationPath(m.test) ||
        harnessProfile && !Object.hasOwn(gateSources, m.gate_id))) throw new Error('Invalid mutation catalog or trial set');
  const digest = /^[a-f0-9]{64}$/;
  for (const m of catalog) {
    const row = trials.find(t => t.id === m.id);
    const command = acceptanceCommand(m, row?.executed_command);
    if (command && row?.executed_command !== command)
      throw new Error('UNCALIBRATED_GATE: ' + command);
    if (!row || row.classification !== m.expected || !Number.isInteger(row.exit) || row.exit <= 0 ||
        !digest.test(row.baseline_output_sha256) || !digest.test(row.mutant_output_sha256)) throw new Error('Unproven mutant ' + m.id);
  }
  const owners = new Map<string,string>();
  const gateIds = harnessProfile ? Object.keys(gateSources) : [...new Set(catalog.map(m => m.gate_id))].sort();
  const gates = gateIds.map(gate_id => {
    const mutants = catalog.filter(m => m.gate_id === gate_id);
    const valid = mutants.filter(m => m.expected === 'KILLED');
    if (!valid.length) throw new Error('No semantic mutants for ' + gate_id);
    const proofs = mutants.map(m => trials.find(t => t.id === m.id)!);
    const check_commands = [...new Set(valid.flatMap(m => acceptanceCommand(m, proofs.find(t => t.id === m.id)?.executed_command) ?? []))].sort();
    for (const cmd of check_commands) {
      if (owners.has(cmd)) throw new Error('Ambiguous command calibration: ' + cmd);
      owners.set(cmd,gate_id);
    }
    const manifests = check_commands.some(cmd => /^npm\s/.test(cmd)) ? ['package.json'] : [];
    return { gate_id, check_commands, target_sha256: hashInputs([...(harnessProfile ? gateSources[gate_id] : []), ...mutants.map(m => m.path)]),
      test_sha256: hashInputs([...manifests,...mutants.map(m => m.test)]), killed: proofs.filter(t => t.classification === 'KILLED').length,
      total: valid.length, mutation_proof_sha256: jcsSha256(proofs) };
  });
  const total = gates.reduce((n, gate) => n + gate.total, 0);
  const killed = gates.reduce((n, g) => n + g.killed, 0);
  if (total < (harnessProfile ? 10 : 1) || killed !== total || !trials.some(t => t.classification === 'INVALID_MUTANT')) {
    throw new Error('Incomplete calibration controls');
  }
  return { source_command: 'gate-calibration', status: 'PASS', killed, total_valid_mutants: total,
    gates, trials };
}

type Snapshot = ReturnType<typeof worktreeFingerprint>;

function nativeArtifacts(harness: string) {
  const dir = join(harness,'.forge/bin');
  const stat = lstatSync(dir,{throwIfNoEntry:false});
  if (!stat) return jcsSha256(null);
  if (!stat.isDirectory() || realpathSync.native(dir) !== dir) throw new Error('Invalid native artifact directory');
  return jcsSha256(readdirSync(dir).sort().map(name => [name, regularFileDigest(join(dir,name))]));
}

export function calibrationEnvironment(root: string, harness: string, snapshot: Snapshot) {
  harness = realpathSync.native(harness);
  const runtime = realpathSync.native(root) === harness ? snapshot : worktreeFingerprint(harness,true);
  if (!snapshot.dependencyDigest || !runtime.dependencyDigest) throw new Error('Missing dependency fingerprint');
  // A trial runs in a copy without Git metadata, so its result depends on the files and not on the commit.
  return {mutations_sha256:regularFileDigest(projectFile(root,'.mutations')),
    worktree_digest:snapshot.contentDigest, dependency_digest:snapshot.dependencyDigest,
    harness_worktree_digest:runtime.contentDigest, harness_dependency_digest:runtime.dependencyDigest,
    harness_bin_digest:nativeArtifacts(harness), node_version:process.version, platform:process.platform, arch:process.arch};
}

export function calibrationReceipt(root: string, trials: MutationTrial[], harness = HARNESS, snapshot = worktreeFingerprint(root,true),
    environment = calibrationEnvironment(root,harness,snapshot)) {
  return {...mutationResults(root,trials,harness), ...environment, runner_sha256:jcsSha256(environment)};
}

type GateCalibration = {hash:string; commands:ReadonlyMap<string,string>};
let validated: {key:string; result:GateCalibration} | undefined;

/** Every accepted command has a unique gate with at least one measured semantic kill. */
export function verifiedCalibration(project: string, harness: string, requiredCommands: Iterable<string> = [], current?: Snapshot): GateCalibration | undefined {
  try {
    const root = realpathSync.native(project);
    const name = '.forge/evidence/gate-calibration.json';
    const file = realpathSync.native(join(root, name));
    if (relative(root, file) !== relative(root, join(root, name))) return;
    const bytes = readFileSync(file);
    const hash = sha256Hex(bytes);
    const snapshot = current ?? worktreeFingerprint(root,true);
    harness = realpathSync.native(harness);
    const environment = calibrationEnvironment(root,harness,snapshot);
    const key = jcsSha256([root,harness,hash,environment]);
    if (validated?.key !== key) {
      const receipt = JSON.parse(bytes.toString('utf8'));
      if (receipt.runner_sha256 !== jcsSha256(environment)) return;
      const expected = calibrationReceipt(root,receipt.trials,harness,snapshot,environment);
      if (jcsSha256(receipt) !== jcsSha256(expected)) return;
      const commands = new Map<string,string>();
      for (const gate of expected.gates) {
        for (const command of gate.check_commands) {
          commands.set(command,gate.gate_id);
        }
      }
      validated = {key,result:{hash,commands}};
    }
    for (const command of requiredCommands) if (!validated.result.commands.has(command)) return;
    return validated.result;
  } catch { return; }
}

export function verifyGateCalibration(project: string, harness: string): boolean {
  return verifiedCalibration(project,harness) !== undefined;
}
