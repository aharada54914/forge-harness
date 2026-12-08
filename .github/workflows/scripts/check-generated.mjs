import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { entryMjs, HOOK_FILES, renderHookFile, syncHostAdapters } from '../../../src/hostgen/sync.ts';

export const PORTABLE_HOOK_RULE =
  'Generated hooks must resolve the checkout at runtime from the hook file location or a relative path. ' +
  'Do not commit an absolute checkout path; forge manifest sync --check has to pass on any machine.';

const ABSOLUTE_CHECKOUT = /\/Users\/|\/home\/|[A-Za-z]:[\\/]/;

export function checkCommittedHooks(root) {
  const read = path => readFileSync(join(root, path), 'utf8');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const trust = JSON.parse(read('.forge/hooks/trust.json'));
  const hookSha = hash(readFileSync(join(root, 'bin/forge-hook.mjs')));
  assert.equal(trust.hookSha, hookSha);
  assert.deepEqual(Object.keys(trust).sort(), ['entrySha', 'harness', 'hookSha']);
  assert.equal(trust.harness, '.');
  const entry = entryMjs('.', hookSha, false, undefined, true);
  assert.equal(read('.forge/hooks/entry.mjs'), entry);
  assert.equal(trust.entrySha, hash(entry));
  assert.equal(read('.forge/hooks/plugin-entry.mjs'), entryMjs('.', hookSha, true, undefined, true));
  for (const [host, file] of Object.entries(HOOK_FILES)) {
    const expected = renderHookFile(host, root, undefined, true, null);
    assert.deepEqual(readFileSync(join(root, file)), Buffer.from(expected), file);
    assert.doesNotMatch(expected, ABSOLUTE_CHECKOUT, PORTABLE_HOOK_RULE);
  }
  for (const file of ['.forge/hooks/trust.json', '.forge/hooks/entry.mjs', '.forge/hooks/plugin-entry.mjs', 'hooks/hooks.json'])
    assert.doesNotMatch(read(file), ABSOLUTE_CHECKOUT, PORTABLE_HOOK_RULE);
}

if (import.meta.main) {
  const root = realpathSync('.');
  checkCommittedHooks(root);
  const planned = new Set();
  const check = syncHostAdapters(root, root, {
    checkOnly: true, watchInput: path => planned.add(relative(root, path).split(sep).join('/')),
  });
  assert.deepEqual(check.errors ?? [], []);
  assert.deepEqual(check.driftedFiles, [], PORTABLE_HOOK_RULE);
  const roots = ['.agents/agents', '.agents/skills', '.claude/agents', '.claude/skills', '.codex/agents', '.github/agents'];
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...roots], {encoding: 'utf8'}).split('\0').filter(Boolean);
  assert.deepEqual(tracked.filter(path => !planned.has(path)), [], 'obsolete tracked adapters');
}
