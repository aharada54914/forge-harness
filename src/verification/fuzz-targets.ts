import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { HOST_IDS, type HostId } from '../contracts.ts';
import { isLocalWindowsPath, needsShortWindowsPath } from '../hostgen/windows-path.ts';
import { parseYaml } from '../packs/yaml.ts';
import { canonicalizeJcs, jcsSha256 } from '../pure/jcs.ts';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';
import { evaluatePreToolHook, scanAntiAlibi } from '../security/hook-guard.ts';
import { analyzeAiAntiPatterns } from '../security/plankton-hook.ts';
import { fuzzGen, mutateJson, mutateString, type FuzzTarget } from './fuzzer.ts';
import { constant, elements, frequency, int, jsonEqual, oneOf, tuple } from './pbt-engine.ts';

function payload(host: HostId, name: string, args: Record<string, string>): string {
  switch (host) {
    case 'antigravity': return JSON.stringify({ toolCall: { name, args } });
    case 'copilot': return JSON.stringify({ toolName: name, toolArgs: JSON.stringify(args) });
    case 'codex': return JSON.stringify({ codex: true, tool_name: name, tool_input: args });
    case 'claude-code': return JSON.stringify({ tool_name: name, tool_input: args });
  }
}

function checkHook(host: HostId, raw: string, forbidden = false) {
  const result = evaluatePreToolHook(raw, { forceHost: host, cwd: import.meta.dirname, env: {} });
  assert.equal(typeof result.allowed, 'boolean');
  assert.equal(typeof result.stdout, 'string');
  assert.equal(typeof result.stderr, 'string');
  assert.ok(HOST_IDS.includes(result.detectedHost));
  assert.equal(result.exitCode, host === 'antigravity' || result.allowed ? 0 : 2);
  assert.doesNotMatch(result.stdout, /[^\x00-\x7f]/);
  const body = result.stdout ? JSON.parse(result.stdout) : undefined;
  if (host === 'antigravity') assert.equal(body?.decision, result.allowed ? 'allow' : 'deny');
  if (forbidden) assert.equal(result.allowed, false, host + ' allowed a protected operation');
}

const hook: FuzzTarget<string> = {
  name: 'hook-guard',
  generate: frequency(
    [4, fuzzGen.adversarialString()], [3, fuzzGen.adversarialJson().map(v => JSON.stringify(v))],
    [2, elements('{"toolCall":', '\0', '$(id)', 'echo x && git commit --no-verify')],
    [1, constant(4 * 1024 * 1024 + 1).map(size => 'x'.repeat(size))],
  ),
  mutate: mutateString,
  check(raw) {
    for (const host of HOST_IDS) {
      checkHook(host, raw);
      const text = raw.slice(0, 1024);
      checkHook(host, payload(host, 'Bash', { command: 'echo ' + text }));
      checkHook(host, payload(host, 'Bash', { command: 'git commit --no-verify' }), true);
      for (const file_path of ['changes/CHG-001/state.json', 'biome.json']) {
        checkHook(host, payload(host, 'Write', { file_path, content: text }), true);
      }
    }
  },
};

const yaml: FuzzTarget<string> = {
  name: 'yaml-parser',
  generate: oneOf(
    fuzzGen.adversarialString(),
    elements('__proto__:\n  polluted: true', 'constructor: {prototype: {polluted: true}}', 'a: [1,,2]', 'a: &a [*a]', 'a: 1\na: 2'),
    int(1, 192).map(n => 'key: ' + '['.repeat(n) + 'null' + ']'.repeat(n)),
    tuple(fuzzGen.adversarialString(64), fuzzGen.adversarialString(256)).map(([k, v]) =>
      JSON.stringify(k) + ':\n  - ' + JSON.stringify(v) + '\n  - {value: ' + v + '}'),
  ),
  mutate: mutateString,
  check(input) {
    try { parseYaml(input); }
    catch (error) { assert.ok(error instanceof Error && !(error instanceof RangeError)); }
    assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
  },
};

function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)]));
  return value;
}

function wellFormed(value: unknown): boolean {
  if (typeof value === 'string') return value.isWellFormed();
  if (value && typeof value === 'object') return Object.entries(value).every(([k, v]) => k.isWellFormed() && wellFormed(v));
  return true;
}

const jcs: FuzzTarget = {
  name: 'jcs-canonical',
  generate: fuzzGen.adversarialJson(),
  mutate: mutateJson,
  check(value) {
    if (!wellFormed(value)) {
      assert.throws(() => canonicalizeJcs(value), /lone surrogate/);
      assert.throws(() => jcsSha256(value), /lone surrogate/);
      return;
    }
    const output = canonicalizeJcs(value);
    const parsed = JSON.parse(output);
    assert.ok(jsonEqual(value, parsed));
    assert.equal(canonicalizeJcs(parsed), output);
    assert.equal(canonicalizeJcs(value), output);
    assert.equal(jcsSha256(value), jcsSha256(reversed(value)));
  },
};

const schema: FuzzTarget = {
  name: 'schema-validator',
  generate: fuzzGen.adversarialJson(),
  mutate: mutateJson,
  check(value) {
    for (const file of ['forge-config.schema.json', 'forge-manifest.schema.json']) {
      const result = validateAgainstSchemaFile(file, value);
      assert.equal(typeof result.valid, 'boolean');
      assert.ok(Array.isArray(result.errors) && result.errors.every(e => typeof e === 'string'));
      assert.equal(result.valid, result.errors.length === 0);
    }
  },
};

const windows: FuzzTarget<string> = {
  name: 'windows-path',
  generate: oneOf(
    fuzzGen.adversarialString(),
    tuple(elements('C:\\', 'z:/', '\\\\?\\C:\\', '\\\\server\\share\\', 'C:', '..\\'), fuzzGen.adversarialString(512))
      .map(parts => parts.join('')),
    int(236, 238).map(n => 'C:\\' + 'a'.repeat(n)),
  ),
  mutate: mutateString,
  check(path) {
    for (const value of [path, win32.normalize(path)]) {
      const drive = value.slice(0, 3);
      assert.equal(isLocalWindowsPath(value), win32.isAbsolute(value) && drive[1] === ':' && drive[2] === '\\' && /^[A-Za-z]/.test(drive));
      assert.equal(needsShortWindowsPath(value), Buffer.byteLength(value, 'utf16le') >= 480);
    }
  },
};

const antiAlibi: FuzzTarget<string> = {
  name: 'anti-alibi',
  generate: fuzzGen.adversarialString(512),
  mutate: mutateString,
  check(input) {
    const tokens = ['AKIA' + 'A'.repeat(16), 'ghp_' + 'z'.repeat(36)];
    for (const [file, prefix] of [['a.ts', '//'], ['a.py', '#'], ['a.rs', '//'], ['a.sql', '--']]) {
      const snippet = ['const x = "' + tokens[0] + '";', 'return "' + tokens[1] + '";', 'x();']
        .map(line => prefix + ' ' + line).join('\n') + '\n' + input;
      const hits = scanAntiAlibi(file, snippet);
      const diagnostics = analyzeAiAntiPatterns(file, snippet);
      assert.ok(hits.length && diagnostics.some(d => d.rule === 'AI_PLAINTEXT_SECRET'));
      const output = JSON.stringify([hits, diagnostics]);
      for (const token of tokens) assert.ok(!output.includes(token), 'Raw credential in diagnostic');
    }
  },
};

export const BUILTIN_FUZZ_TARGETS: ReadonlyMap<string, FuzzTarget> = new Map(
  [hook, yaml, jcs, schema, windows, antiAlibi].map(target => [target.name, target]),
);

export function listBuiltinFuzzTargets(): FuzzTarget[] {
  return [...BUILTIN_FUZZ_TARGETS.values()];
}
