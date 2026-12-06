import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, posix, relative, sep, win32 } from 'node:path';
import { entryMjs, HOOK_FILES, renderHookFile, syncHostAdapters } from '../../../src/hostgen/sync.ts';

export function checkCommittedHooks(root) {
  const read = path => readFileSync(join(root, path), 'utf8');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const trust = JSON.parse(read('.forge/hooks/trust.json'));
  const hookSha = hash(readFileSync(join(root, 'bin/forge-hook.mjs')));
  assert.equal(trust.hookSha, hookSha);
  const native = trust.fastBin === undefined ? undefined : {path: trust.fastBin, sha: trust.fastSha};
  assert.deepEqual(Object.keys(trust).sort(), ['entrySha', 'harness', 'hookSha', ...(native ? ['fastBin', 'fastSha'] : [])].sort());
  const paths = posix.isAbsolute(trust.harness) ? posix : win32;
  assert.ok(paths.isAbsolute(trust.harness));
  if (native) {
    assert.match(native.sha, /^[a-f0-9]{64}$/);
    assert.equal(native.path, paths.join(trust.harness, '.forge/bin/forge-fast'));
  }
  const entry = entryMjs('.', hookSha, false, native);
  assert.equal(read('.forge/hooks/entry.mjs'), entry);
  assert.equal(trust.entrySha, hash(entry));
  assert.equal(read('.forge/hooks/plugin-entry.mjs'), entryMjs(trust.harness, hookSha, true));
  for (const [host, file] of Object.entries(HOOK_FILES)) {
    const expected = renderHookFile(host, trust.harness, native?.path, true, null);
    assert.deepEqual(readFileSync(join(root, file)), Buffer.from(expected), file);
  }
}

if (import.meta.main) {
  const root = realpathSync('.');
  checkCommittedHooks(root);
  // The runner installs its own native binaries and hook registrations after this read-only check.
  const machineFiles = new Set([
    ...Object.values(HOOK_FILES),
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
}
