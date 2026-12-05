import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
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

export function mutationCatalog(harness: string): CalibrationMutant[] {
  return readFileSync(join(harness, '.mutations'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}



/** Both writer and consumer derive expected gate membership from the installed catalog. */
export function calibrationReceipt(harness: string, trials: MutationTrial[], inputs = new Map<string,Buffer>()) {
  const hashes = new Map<string,string>();
  function hashInputs(paths: string[]) {
    return jcsSha256([...new Set(paths)].sort().map(path => {
      if (!hashes.has(path)) {
        const bytes = readFileSync(join(harness,path));
        inputs.set(path,bytes);
        hashes.set(path,sha256Hex(bytes));
      }
      return [path,hashes.get(path)];
    }));
  }
  const catalog = mutationCatalog(harness);
  const ids = new Set(catalog.map(m => m.id));
  if (ids.size !== catalog.length || trials.length !== catalog.length ||
      new Set(trials.map(t => t.id)).size !== ids.size ||
      catalog.some(m => !Object.hasOwn(gateSources, m.gate_id))) throw new Error('Invalid mutation catalog or trial set');
  const digest = /^[a-f0-9]{64}$/;
  for (const m of catalog) {
    const row = trials.find(t => t.id === m.id);
    if (!row || row.classification !== m.expected || !Number.isInteger(row.exit) || row.exit <= 0 ||
        !digest.test(row.baseline_output_sha256) || !digest.test(row.mutant_output_sha256)) throw new Error('Unproven mutant ' + m.id);
  }
  const gates = Object.entries(gateSources).map(([gate_id, sources]) => {
    const mutants = catalog.filter(m => m.gate_id === gate_id);
    const valid = mutants.filter(m => m.expected === 'KILLED');
    if (!valid.length) throw new Error('No semantic mutants for ' + gate_id);
    const proofs = mutants.map(m => trials.find(t => t.id === m.id)!);
    return { gate_id, target_sha256: hashInputs([...sources, ...mutants.map(m => m.path)]),
      test_sha256: hashInputs(mutants.map(m => m.test)), killed: proofs.filter(t => t.classification === 'KILLED').length,
      total: valid.length, mutation_proof_sha256: jcsSha256(proofs) };
  });
  const total = gates.reduce((n, gate) => n + gate.total, 0);
  if (total < 10 || !trials.some(t => t.classification === 'INVALID_MUTANT')) throw new Error('Incomplete calibration controls');
  return { source_command: 'gate-calibration', status: 'PASS', killed: gates.reduce((n, g) => n + g.killed, 0),
    total_valid_mutants: total, runner_sha256: hashInputs(
      ['.mutations', 'tests/mutations/run-mutations.ts', 'src/ledger/gate-calibration.ts']), gates, trials };
}

let validated: {harness:string; hash:string; inputs:Map<string,Buffer>} | undefined;

export function verifiedCalibrationHash(project: string, harness: string): string | undefined {
  try {
    const root = realpathSync(project);
    const name = '.forge/evidence/gate-calibration.json';
    const file = realpathSync(join(root, name));
    if (relative(root, file) !== relative(root, join(root, name))) return undefined;
    const bytes = readFileSync(file);
    const hash = sha256Hex(bytes);
    if (validated?.harness === harness && validated.hash === hash &&
        [...validated.inputs].every(([path,previous]) => readFileSync(join(harness,path)).equals(previous))) return hash;
    const receipt = JSON.parse(bytes.toString('utf8'));
    const inputs = new Map<string,Buffer>();
    if (jcsSha256(receipt) === jcsSha256(calibrationReceipt(harness,receipt.trials,inputs))) {
      validated = {harness,hash,inputs};
      return hash;
    }
  } catch { return undefined; }
}

export function verifyGateCalibration(project: string, harness: string): boolean {
  return verifiedCalibrationHash(project,harness) !== undefined;
}
