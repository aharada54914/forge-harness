import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'forge-links-'));
try {
  writeFileSync(join(dir, 'file'), '');
  assert.throws(() => symlinkSync(join(dir, 'file'), join(dir, 'file-link'), 'file'), { code: 'EPERM' });
  assert.throws(() => symlinkSync(dir, join(dir, 'dir-link'), 'dir'), { code: 'EPERM' });
  symlinkSync(dir, join(dir, 'junction'), 'junction');
  assert.ok(lstatSync(join(dir, 'junction')).isSymbolicLink());
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('This process can create junctions but not symbolic links, like a standard user.');
