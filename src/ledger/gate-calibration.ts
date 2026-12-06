import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';

export interface CalibrationMutant {
  id: string;
  gate_id: string;
  path: string;
  find: string;
  replace: string;
  test: string;
  title: string;
  expected: 'KILLED' | 'INVALID_MUTANT';
}

export interface MutationTrial {
  id: string;
  classification: 'KILLED' | 'SURVIVED' | 'INVALID_MUTANT';
  exit: number;
  baseline_output_sha256: string;
  mutant_output_sha256: string;
}

const HARNESS = resolve(import.meta.dirname, '../..');

// The Harness's own catalog must cover every one of its gates. Any other project names its
// gates freely, and each gate's inputs are the files its mutants plant into.
const gateSources: Record<string, string[]> = {
  'state-transitions': ['src/pure/transitions.ts'],
  'hook-guard': ['src/security/hook-guard.ts'],
  'ledger': ['src/ledger/epoch-store.ts', 'src/ledger/worktree-digest.ts', 'src/ledger/git-head.ts'],
  'sql-expand-contract': ['src/packs/sql.ts'],
  'ddd-statechart': ['src/packs/ddd.ts'],
  'anti-alibi': ['src/security/anti-alibi.ts', 'src/security/hook-guard.ts'],
  'native-launcher': ['native/forge-fast.c', 'bin/forge-hook.mjs'],
  'host-registration': ['src/hostgen/sync.ts', 'src/overdrive/engine.ts'],
  'overdrive-evidence': ['src/packs/support.ts', 'src/packs/cloud.ts', 'src/ledger/worktree-digest.ts', 'src/ledger/git-head.ts', 'src/ledger/quality-evidence.ts', 'src/overdrive/engine.ts', 'src/cli.ts', 'src/pure/transitions.ts'],
};
const RUNNER_FILES = ['tests/mutations/run-mutations.ts', 'src/ledger/gate-calibration.ts'];
const PROJECT_FILE = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;
const CONTROL_PLANE = /^(?:changes|node_modules)\//;

/** A mutant may only name a project-relative file outside the control plane. */
export function calibrationPath(path: unknown): path is string {
  return typeof path === 'string' && PROJECT_FILE.test(path) && !CONTROL_PLANE.test(path);
}

export function mutationCatalog(root: string): CalibrationMutant[] {
  return readFileSync(projectFile(root, '.mutations'), 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
}

function projectFile(root: string, path: string) {
  if (!calibrationPath(path) && path !== '.mutations') throw new Error('Invalid calibration path ' + path);
  const base = realpathSync(root);
  const file = realpathSync(join(base, path));
  if (file !== join(base, path)) throw new Error('Calibration path escapes the project: ' + path);
  return file;
}

/** Both writer and consumer derive expected gate membership from the project's own catalog. */
export function calibrationReceipt(root: string, trials: MutationTrial[], inputs = new Map<string,Buffer>(), harness = HARNESS, harnessProfile = realpathSync(root) === realpathSync(harness)) {
  const hashes = new Map<string,string>();
  const hashFile = (file: string) => {
    if (!hashes.has(file)) {
      const bytes = readFileSync(file);
      inputs.set(file,bytes);
      hashes.set(file,sha256Hex(bytes));
    }
    return hashes.get(file)!;
  };
  const hashInputs = (paths: string[]) => jcsSha256([...new Set(paths)].sort().map(path => [path,hashFile(projectFile(root,path))]));
  const catalog = mutationCatalog(root);
  const ids = new Set(catalog.map(m => m.id));
  if (!catalog.length || ids.size !== catalog.length || trials.length !== catalog.length ||
      new Set(trials.map(t => t.id)).size !== ids.size ||
      catalog.some(m => typeof m.gate_id !== 'string' || !m.gate_id || !calibrationPath(m.path) || !calibrationPath(m.test) ||
        harnessProfile && !Object.hasOwn(gateSources, m.gate_id))) throw new Error('Invalid mutation catalog or trial set');
  const digest = /^[a-f0-9]{64}$/;
  for (const m of catalog) {
    const row = trials.find(t => t.id === m.id);
    if (!row || row.classification !== m.expected || !Number.isInteger(row.exit) || row.exit <= 0 ||
        !digest.test(row.baseline_output_sha256) || !digest.test(row.mutant_output_sha256)) throw new Error('Unproven mutant ' + m.id);
  }
  const gateIds = harnessProfile ? Object.keys(gateSources) : [...new Set(catalog.map(m => m.gate_id))].sort();
  const gates = gateIds.map(gate_id => {
    const mutants = catalog.filter(m => m.gate_id === gate_id);
    const valid = mutants.filter(m => m.expected === 'KILLED');
    if (!valid.length) throw new Error('No semantic mutants for ' + gate_id);
    const proofs = mutants.map(m => trials.find(t => t.id === m.id)!);
    return { gate_id, target_sha256: hashInputs([...(harnessProfile ? gateSources[gate_id] : []), ...mutants.map(m => m.path)]),
      test_sha256: hashInputs(mutants.map(m => m.test)), killed: proofs.filter(t => t.classification === 'KILLED').length,
      total: valid.length, mutation_proof_sha256: jcsSha256(proofs) };
  });
  const total = gates.reduce((n, gate) => n + gate.total, 0);
  const killed = gates.reduce((n, g) => n + g.killed, 0);
  if (total < (harnessProfile ? 10 : 1) || killed !== total || !trials.some(t => t.classification === 'INVALID_MUTANT')) {
    throw new Error('Incomplete calibration controls');
  }
  const runner = [['.mutations', hashFile(projectFile(root, '.mutations'))],
    ...RUNNER_FILES.map(path => ['harness:' + path, hashFile(join(harness, path))])];
  return { source_command: 'gate-calibration', status: 'PASS', killed, total_valid_mutants: total,
    runner_sha256: jcsSha256(runner), gates, trials };
}

let validated: {root:string; harness:string; hash:string; inputs:Map<string,Buffer>; tests:Set<string>} | undefined;

/** Only a receipt recomputed from this project's catalog, sources and tests calibrates its gate. */
export function verifiedCalibrationHash(project: string, harness: string, requiredTests: readonly string[] = []): string | undefined {
  try {
    const root = realpathSync(project);
    const name = '.forge/evidence/gate-calibration.json';
    const file = realpathSync(join(root, name));
    if (relative(root, file) !== relative(root, join(root, name))) return undefined;
    const bytes = readFileSync(file);
    const hash = sha256Hex(bytes);
    if (validated?.root === root && validated.harness === harness && validated.hash === hash &&
        [...validated.inputs].every(([path,previous]) => realpathSync.native(path) === path && readFileSync(path).equals(previous))) {
      return requiredTests.every(test => validated!.tests.has(test)) ? hash : undefined;
    }
    const receipt = JSON.parse(bytes.toString('utf8'));
    if (!Number.isInteger(receipt.total_valid_mutants) || receipt.total_valid_mutants <= 0 ||
        receipt.killed !== receipt.total_valid_mutants) return undefined;
    const inputs = new Map<string,Buffer>();
    if (jcsSha256(receipt) === jcsSha256(calibrationReceipt(root,receipt.trials,inputs,harness))) {
      const tests = new Set(mutationCatalog(root).filter(m => m.expected === 'KILLED').map(m => m.test));
      validated = {root,harness,hash,inputs,tests};
      return requiredTests.every(test => tests.has(test)) ? hash : undefined;
    }
  } catch { return undefined; }
}

export function verifyGateCalibration(project: string, harness: string): boolean {
  return verifiedCalibrationHash(project,harness) !== undefined;
}
