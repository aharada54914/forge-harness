import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { posix, relative, sep, win32 } from 'node:path';
import { entryMjs, syncHostAdapters } from '../../../src/hostgen/sync.ts';

const root = realpathSync('.');
const read = path => readFileSync(path, 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const trust = JSON.parse(read('.forge/hooks/trust.json'));
const hookSha = hash(readFileSync('bin/forge-hook.mjs'));
assert.equal(trust.hookSha, hookSha);
const native = trust.fastBin === undefined ? undefined : {path: trust.fastBin, sha: trust.fastSha};
const paths = posix.isAbsolute(trust.harness) ? posix : win32;
assert.ok(paths.isAbsolute(trust.harness));
if (native) {
  assert.match(native.sha, /^[a-f0-9]{64}$/);
  assert.equal(native.path, paths.join(trust.harness, '.forge/bin/forge-fast'));
} else {
  assert.equal(trust.fastSha, undefined);
}
const entry = entryMjs('.', hookSha, false, native);
assert.equal(read('.forge/hooks/entry.mjs'), entry);
assert.equal(trust.entrySha, hash(entry));
assert.equal(read('.forge/hooks/plugin-entry.mjs'), entryMjs(trust.harness, hookSha, true));

// The runner installs its own native binaries and hook registrations after this read-only check.
const machineFiles = new Set([
  '.agents/hooks.json', '.claude/settings.json', '.codex/hooks.json', '.github/hooks/forge-hooks.json',
  '.forge/hooks/trust.json', '.forge/hooks/entry.mjs', '.forge/hooks/plugin-entry.mjs',
]);
const planned = new Set();
const check = syncHostAdapters(root, root, {
  checkOnly: true, watchInput: path => planned.add(relative(root, path).split(sep).join('/')),
});
assert.deepEqual(check.errors ?? [], []);
assert.deepEqual(check.driftedFiles.filter(path => !machineFiles.has(path)), []);
const roots = ['.agents/agents', '.agents/skills', '.claude/agents', '.claude/skills', '.codex/agents', '.github/agents'];
const tracked = execFileSync('git', ['ls-files', '-z', '--', ...roots], {encoding: 'utf8'}).split('\0').filter(Boolean);
assert.deepEqual(tracked.filter(path => !planned.has(path)), [], 'obsolete tracked adapters');
