import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import test from 'node:test';
import { entryMjs, HOOK_FILES, renderHookFile } from '../../../src/hostgen/sync.ts';
import { checkCommittedHooks } from './check-generated.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

for (const harness of ['/home/runner/work/forge-harness/forge-harness', String.raw`D:\a\forge-harness\forge-harness`]) {
  test('verify committed hooks from ' + harness, t => {
    const root = mkdtempSync(join(tmpdir(), 'forge-generated-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    function put(file, body) {
      mkdirSync(dirname(join(root, file)), {recursive: true});
      writeFileSync(join(root, file), body);
    }

    const hook = readFileSync(new URL('../../../bin/forge-hook.mjs', import.meta.url));
    put('bin/forge-hook.mjs', hook);
    const hookSha = hash(hook);
    const native = posix.isAbsolute(harness) ? {path: posix.join(harness, '.forge/bin/forge-fast'), sha: hash('fixture')} : undefined;
    const entry = entryMjs('.', hookSha, false, native);
    const trust = {harness, hookSha, entrySha: hash(entry), ...(native && {fastBin: native.path, fastSha: native.sha})};
    put('.forge/hooks/trust.json', JSON.stringify(trust));
    put('.forge/hooks/entry.mjs', entry);
    put('.forge/hooks/plugin-entry.mjs', entryMjs(harness, hookSha, true));
    for (const [host, file] of Object.entries(HOOK_FILES)) {
      put(file, renderHookFile(host, harness, native?.path, true, null));
    }
    const codex = JSON.parse(readFileSync(join(root, HOOK_FILES.codex))).hooks.PreToolUse[0].hooks[0];
    assert.ok(codex.command.includes(native?.path ?? win32.join(harness, '.forge/hooks/entry.mjs')));
    checkCommittedHooks(root);

    for (const [host, from, to] of [
      ['claude-code', '"onFailure": "block"', '"onFailure": "allow"'],
      ['antigravity', '"enabled": true', '"enabled": false'],
      ['codex', '"_forgeManaged": true', '"_forgeManaged": false'],
      ['copilot', '"timeoutSec": 10', '"timeoutSec":  10'],
    ]) {
      const file = HOOK_FILES[host];
      const original = readFileSync(join(root, file), 'utf8');
      put(file, original.replace(from, to));
      assert.throws(() => checkCommittedHooks(root), err => err.code === 'ERR_ASSERTION' && err.message.startsWith(file));
      put(file, original);
    }
    put('.forge/hooks/trust.json', JSON.stringify({...trust, unexpected: true}));
    assert.throws(() => checkCommittedHooks(root), {code: 'ERR_ASSERTION'});
  });
}
