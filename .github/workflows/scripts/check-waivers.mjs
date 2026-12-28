import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { waiverErrors } from '../../../src/security/anti-alibi.ts';

const file = '.forge/waivers.json';
if (existsSync(file)) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const entries = Array.isArray(data) ? data : data.waivers;
  assert.ok(Array.isArray(entries), 'Expected a waiver list');
  entries.forEach((entry, index) => assert.deepEqual(waiverErrors(entry), [], 'Invalid waiver ' + index));
}
