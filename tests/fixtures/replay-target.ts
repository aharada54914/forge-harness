import test from 'node:test';
import { checkProperty, int } from '../../src/verification/pbt-engine.ts';

test('reports the seed and run count that the engine used', t => {
  const { seed, runs } = checkProperty('replay target', int(0, 1), () => true);
  t.diagnostic(`seed=${seed} runs=${runs}`);
});
