import assert from 'node:assert/strict';
import { HOST_IDS, type HookEvalResult, type HostId } from '../contracts.ts';

export function checkedAdvisoryHook(result: HookEvalResult, host: HostId, expectWarning = false) {
  assert.equal(result.allowed, true);
  assert.ok(HOST_IDS.includes(result.detectedHost));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, host === 'antigravity' ? '{"decision":"allow"}\n' : '');
  assert.equal(result.stderr, result.code ? 'forge warning: ' + result.code + '\n' : '');
  assert.equal(result.reason, result.code);
  if (expectWarning) assert.ok(result.code, host + ' missed a protected operation');
  return result;
}
