// Replays property tests with a seed from a failure message. The hook refuses a VAR=value prefix, and PowerShell has none.
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values: { seed, runs }, positionals: files } = parseArgs({
  allowPositionals: true, options: { seed: { type: 'string' }, runs: { type: 'string' } },
});
if (!files.length || !/^\d+$/.test(seed ?? '') || !/^[1-9]\d*$/.test(runs ?? '1')) {
  console.error('Usage: node tests/properties/replay.ts --seed N [--runs N] FILE...');
  process.exit(2);
}
const env = { ...process.env, FORGE_PBT_SEED: seed, ...(runs && { FORGE_PBT_RUNS: runs }) };
process.exitCode = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env }).status ?? 1;
