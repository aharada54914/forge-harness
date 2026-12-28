import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { entryMjs, HOOK_FILES, renderHookFile } from '../../../src/hostgen/sync.ts';
import { checkCommittedHooks, PORTABLE_HOOK_RULE } from './check-generated.mjs';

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
    const entry = entryMjs('.', hookSha, false, undefined, true);
    const trust = {harness: '.', hookSha, entrySha: hash(entry)};
    put('.forge/hooks/trust.json', JSON.stringify(trust));
    put('.forge/hooks/entry.mjs', entry);
    put('.forge/hooks/plugin-entry.mjs', entryMjs('.', hookSha, true, undefined, true));
    put('hooks/hooks.json', '{}\n');
    for (const [host, file] of Object.entries(HOOK_FILES)) {
      const body = renderHookFile(host, harness, undefined, true, null);
      assert.equal(body.includes(harness), false, PORTABLE_HOOK_RULE);
      assert.equal(body, renderHookFile(host, root, undefined, true, null));
      put(file, body);
    }
    const codex = JSON.parse(readFileSync(join(root, HOOK_FILES.codex))).hooks.PreToolUse[0].hooks[0];
    assert.match(codex.command, /^node --disallow-code-generation-from-strings \.forge\/hooks\/entry\.mjs --host codex --cwd \. \|\| .*HOOK_LAUNCHER_ERROR/);
    assert.notEqual(codex.onFailure, 'block');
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
