import assert from 'node:assert/strict';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';

export function checkedHook(input: string, options: NonNullable<Parameters<typeof evaluatePreToolHook>[1]>) {
  const result = evaluatePreToolHook(input, options);
  const host = options.forceHost ?? result.detectedHost;
  assert.equal(result.allowed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, host === 'antigravity' ? '{"decision":"allow"}\n' : '');
  assert.equal(result.stderr, result.code ? 'forge warning: ' + result.code + '\n' : '');
  assert.equal(result.reason, result.code);
  return result;
}
