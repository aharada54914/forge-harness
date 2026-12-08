import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { nativeHarnessDefine, nativeStampMatches, writeNativeStamp } from '../../src/daemon/build-fast-client.ts';
import { activeHookLauncher } from '../../src/hostgen/sync.ts';

export const PORTABLE_HOOK_RULE =
  'Generated hooks must resolve the checkout at runtime from the hook file location or a relative path. ' +
  'Do not commit an absolute checkout path; forge manifest sync --check has to pass on any machine.';

const HOOKS = [
  '.forge/hooks/entry.mjs',
  '.forge/hooks/plugin-entry.mjs',
  '.forge/hooks/trust.json',
  '.claude/settings.json',
  '.codex/hooks.json',
  '.github/hooks/forge-hooks.json',
  '.agents/hooks.json',
  'hooks/hooks.json',
];

const ABSOLUTE_CHECKOUT = /\/Users\/|\/home\/|[A-Za-z]:[\\/]/g;

export function absoluteCheckoutLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(ABSOLUTE_CHECKOUT)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

test('committed hook registrations contain no absolute checkout path', () => {
  const hits = HOOKS.flatMap(file =>
    absoluteCheckoutLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits, [], PORTABLE_HOOK_RULE);
});

test('the check flags the pre-fix self-hosted launcher', () => {
  const preFix = '/Users/jrmag/forge-harness/.forge/bin/forge-fast hook --host claude-code --cwd /Users/jrmag/forge-harness';
  assert.deepEqual(absoluteCheckoutLines(preFix), [1, 1], PORTABLE_HOOK_RULE);
});

test('a harness-local native client is not compiled with an absolute checkout path', () => {
  const harness = resolve('/work/forge-harness');
  const bin = join(harness, '.forge', 'bin', 'forge-fast');
  assert.equal(nativeHarnessDefine(harness, bin), undefined, PORTABLE_HOOK_RULE);
  const baked = `-DFORGE_HARNESS_ROOT=${JSON.stringify(harness)}`;
  assert.notEqual(baked, nativeHarnessDefine(harness, bin));
});

test('a native client installed into another repository still records that harness', () => {
  const harness = resolve('/work/forge-harness');
  const bin = join(resolve('/work/other'), '.forge', 'bin', 'forge-fast');
  assert.equal(nativeHarnessDefine(harness, bin), `-DFORGE_HARNESS_ROOT=${JSON.stringify(harness)}`);
});

test('doctor reports native-c only when the stamp matches the binary the hook will run', t => {
  const root = mkdtempSync(join(tmpdir(), 'forge-stamp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, '.forge', 'bin', 'forge-fast');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, 'binary-a');
  chmodSync(bin, 0o755);
  assert.equal(nativeStampMatches(bin), false);
  assert.equal(activeHookLauncher(root), 'node-esm');
  writeNativeStamp(bin);
  assert.equal(nativeStampMatches(bin), true);
  if (process.platform !== 'win32') assert.equal(activeHookLauncher(root), 'native-c');
  writeFileSync(bin, 'binary-b');
  chmodSync(bin, 0o755);
  assert.equal(nativeStampMatches(bin), false);
  assert.equal(activeHookLauncher(root), 'node-esm');
});
