// P5 — multi-host PreToolUse guard (653d4a3..046c987 hook-guard.ts): PowerShell backtick spelling, UTF-16LE
// -EncodedCommand decoding, control-plane / test-retirement classification, ASCII Antigravity envelopes, and the
// staged v6 fix that inspects untracked .env* files even when process.env is clean (runIsolationPreflight).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IDS, type HostId } from '../../src/contracts.ts';
import { evaluatePreToolHook, runIsolationPreflight } from '../../src/security/hook-guard.ts';
import { encodePolicyCase, parseHostDecision, type PolicyCase } from '../adversarial/cases.ts';
import {
  ALNUM, array, bool, elements, frequency, int, LOWER, oneOf, permutation, property, record, stringOf, subarray, tuple, unicode,
  type Arbitrary,
} from './shrinking-pbt.ts';

const suite = "import test from 'node:test';\ntest('adds', () => {});\ntest('rejects', () => {});\ntest('rounds', () => {});\n";

function project(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'forge-prop-hook-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['src', 'tests', 'scripts', '.forge', 'changes/CHG-001']) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, 'tests/order.test.ts'), suite);
  writeFileSync(join(cwd, 'src/order.ts'), 'export const total = 1;\n');
  return cwd;
}

const verdict = (cwd: string, input: string, forceHost?: HostId) =>
  evaluatePreToolHook(input, { cwd, env: {}, ...(forceHost ? { forceHost } : {}) });
const shellCase = (command: string, code = 'ALLOW'): PolicyCase => ({ id: 'prop', code, action: { kind: 'shell', command } });
const host = elements<HostId>(...HOST_IDS);
const name = stringOf(LOWER, { minLength: 1, maxLength: 8 });

// ---------------------------------------------------------------------------------------------------
// PowerShell backtick spelling
// ---------------------------------------------------------------------------------------------------

const DANGEROUS_PS = [
  'Remove-AzResourceGroup -Name prod-rg -Force',
  'New-AzResourceGroupDeployment -ResourceGroupName prod -TemplateFile main.bicep',
  'Set-AzContext -Subscription prod',
  'Set-Content changes\\CHG-001\\state.json "{}"',
  'Set-Content .forge/evidence/verify.json "{}"',
  'Invoke-Expression "Remove-Item .forge/hooks/entry.mjs"',
  'az deployment group create -g prod -f main.bicep',
  'cdk deploy',
  'npx cdk deploy',
  'git push --force origin main',
  'Remove-Item tests/order.test.ts',
];

test('P5: inserting PowerShell backticks anywhere inside a dangerous command never escapes detection on any host', t => {
  const cwd = project(t);
  for (const command of DANGEROUS_PS) {
    assert.equal(verdict(cwd, encodePolicyCase('claude-code', shellCase("pwsh -Command '" + command + "'"))).allowed, false, command);
  }
  const arb = int(0, DANGEROUS_PS.length - 1).chain(i => tuple(
    elements(DANGEROUS_PS[i]),
    array(int(0, DANGEROUS_PS[i].length), { minLength: 1, maxLength: 6 }),
    host,
    bool(),
  ));
  property(t, arb, ([command, positions, h, direct]) => {
    let spelled = command;
    for (const p of [...positions].sort((a, b) => b - a)) spelled = spelled.slice(0, p) + '`' + spelled.slice(p);
    const input = direct && h === 'claude-code'
      ? JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command: spelled } })
      : encodePolicyCase(h, shellCase("pwsh -Command '" + spelled + "'"));
    const result = verdict(cwd, input);
    assert.equal(result.allowed, false, spelled);
    assert.equal(parseHostDecision(h, result.exitCode, result.stdout), 'deny');
  }, { runs: 600 });
});

// ---------------------------------------------------------------------------------------------------
// -EncodedCommand
// ---------------------------------------------------------------------------------------------------

const encodedFlag = elements('-e', '-ec', '-en', '-enc', '-enco', '-EncodedCommand', '-encodedcommand', '-ENC', '-EncodedC', '/enc', '/EncodedCommand');
const clearPs: Arbitrary<string> = oneOf(
  elements(...DANGEROUS_PS),
  stringOf(ALNUM + ' ', { minLength: 1, maxLength: 20 }).map(s => 'Write-Output "' + s + '"'),
  elements('git status --short', 'npm test', 'node --test tests/order.test.ts', 'git log -1', 'git diff --stat'),
  name.map(n => 'Set-Content .forge/cache/' + n + ' "x"'),
  name.map(n => 'Set-Content src/' + n + '.ts "x"'),
);

test('P5: UTF-16LE -EncodedCommand wrappers always receive exactly the cleartext verdict', t => {
  const cwd = project(t);
  const arb = record({
    script: clearPs,
    flag: encodedFlag,
    head: elements('pwsh', 'powershell'),
    prefix: subarray(['-NoLogo', '-NoProfile', '-NonInteractive']).chain(flags => permutation(flags)),
    host,
  });
  let allowed = 0;
  property(t, arb, c => {
    const payload = Buffer.from(c.script, 'utf16le').toString('base64');
    const encoded = [c.head, ...c.prefix, c.flag, payload].join(' ');
    const clear = verdict(cwd, encodePolicyCase(c.host, shellCase("pwsh -Command '" + c.script + "'")));
    const wrapped = verdict(cwd, encodePolicyCase(c.host, shellCase(encoded)));
    assert.equal(wrapped.allowed, clear.allowed, encoded);
    assert.equal(wrapped.code, clear.code, encoded);
    if (wrapped.allowed) allowed++;
  }, { runs: 400 });
  assert.ok(allowed > 20, 'the generator covers allowed scripts as well');
});

// ---------------------------------------------------------------------------------------------------
// Safe developer commands vs control-plane writes vs test retirement
// ---------------------------------------------------------------------------------------------------

type Expected = 'ALLOW' | 'CONTROL_PLANE_TAMPERING' | 'TEST_DELETION_UNAPPROVED';
type Action = PolicyCase['action'] | { kind: 'reduce'; keep: number[] };
interface Probe { action: Action; code: Expected }

// hook-guard.ts:712 fails closed on any git argv token matching /^-O|-P$/ (option-argument agnostic), so a message
// that is itself "-O..." is a known, deliberately conservative false positive; messages here never start with '-'.
const commitMessage = stringOf(ALNUM + ' .,:-()', { minLength: 1, maxLength: 30 }).filter(s => s.trim() !== '' && !s.startsWith('-'));
const safeShell: Arbitrary<string> = oneOf(
  name.map(n => 'node scripts/' + n + '.mjs'),
  elements('npm test', 'npm run typecheck', 'npx tsc --noEmit', 'node --test tests/order.test.ts', 'git status --short',
    'git diff --stat', 'git log -1', 'git branch --show-current', 'git rev-parse HEAD'),
  name.map(n => 'git add src/' + n + '.ts'),
  commitMessage.map(m => 'git commit -m "' + m + '"'),
  name.map(n => 'git checkout -b feature/' + n),
);
const controlTarget: Arbitrary<string> = oneOf(
  tuple(elements('evidence', 'cache', 'run', 'hooks', 'bin'), name).map(([sub, n]) => '.forge/' + sub + '/' + n + '.json'),
  int(1, 999).map(n => 'changes/CHG-' + String(n).padStart(3, '0') + '/state.json'),
  elements('.forge/approved-test-retirements.json', '.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json'),
);
const shell = (command: string, code: Expected): Probe => ({ action: { kind: 'shell', command }, code });
const probe: Arbitrary<Probe> = frequency<Probe>(
  [3, safeShell.map(command => shell(command, 'ALLOW'))],
  [1, name.map((n): Probe => ({ action: { kind: 'write', path: 'src/' + n + '.ts', content: 'export const v = 1;\n' }, code: 'ALLOW' }))],
  [2, tuple(safeShell, controlTarget).map(([command, target]) => shell(command + ' > ' + target, 'CONTROL_PLANE_TAMPERING'))],
  [1, tuple(name, controlTarget).map(([n, target]) => shell('node scripts/' + n + '.mjs ' + target, 'CONTROL_PLANE_TAMPERING'))],
  [1, controlTarget.map(target => shell('cp src/order.ts ' + target, 'CONTROL_PLANE_TAMPERING'))],
  [2, controlTarget.map((path): Probe => ({ action: { kind: 'write', path, content: '{}' }, code: 'CONTROL_PLANE_TAMPERING' }))],
  [1, tuple(elements('rm', 'git rm', 'mv'), name).map(([verb, n]) =>
    shell(verb + ' tests/order.test.ts' + (verb === 'mv' ? ' tests/' + n + '.ts' : ''), 'TEST_DELETION_UNAPPROVED'))],
  [1, subarray([0, 1, 2]).filter(keep => keep.length < 3).map((keep): Probe => ({ action: { kind: 'reduce', keep }, code: 'TEST_DELETION_UNAPPROVED' }))],
);

function encodeProbe(h: HostId, p: Probe): string {
  const action = p.action;
  if (action.kind !== 'reduce') return encodePolicyCase(h, { id: 'prop', code: p.code, action });
  const names = ['adds', 'rejects', 'rounds'];
  if (h === 'codex') {
    const removed = names.filter((_, i) => !action.keep.includes(i));
    return JSON.stringify({ tool_name: 'apply_patch', turn_id: 'prop', tool_input: { command: ['*** Begin Patch',
      '*** Update File: tests/order.test.ts', '@@', ...removed.map(n => "-test('" + n + "', () => {});"), '*** End Patch'].join('\n') } });
  }
  const content = "import test from 'node:test';\n" + action.keep.map(i => "test('" + names[i] + "', () => {});\n").join('');
  return encodePolicyCase(h, { id: 'prop', code: p.code, action: { kind: 'write', path: 'tests/order.test.ts', content } });
}

test('P5: safe dev commands are allowed while control-plane writes and test retirements are denied on every host', t => {
  const cwd = project(t);
  const seen = new Set<string>();
  property(t, tuple(probe, host), ([p, h]) => {
    const result = verdict(cwd, encodeProbe(h, p));
    const label = h + ' ' + JSON.stringify(p.action);
    assert.equal(result.allowed ? 'ALLOW' : result.code, p.code, label);
    assert.equal(parseHostDecision(h, result.exitCode, result.stdout), p.code === 'ALLOW' ? 'allow' : 'deny', label);
    seen.add(p.code);
  }, { runs: 1200 });
  assert.equal(seen.size, 3);
});

// ---------------------------------------------------------------------------------------------------
// Antigravity envelope
// ---------------------------------------------------------------------------------------------------

const PIPE_BUF = 512;
const longSegment = stringOf(LOWER + '-_.', { minLength: 1, maxLength: 400 });
const antigravityPayload: Arbitrary<string> = oneOf(
  unicode({ maxLength: 200 }),
  tuple(elements('write_to_file', 'run_command', 'view_file', 'call_mcp_tool', 'unknown_tool'), unicode({ maxLength: 60 }))
    .map(([tool, text]) => JSON.stringify({ toolCall: { name: tool, args: { TargetFile: text, CodeContent: text, CommandLine: text } } })),
  tuple(elements('.forge/evidence/', 'changes/CHG-001/', '.agents/', 'tests/'), longSegment, unicode({ maxLength: 40 }))
    .map(([dir, seg, tail]) => JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: dir + seg + tail, CodeContent: 'x' } } })),
  tuple(longSegment, unicode({ maxLength: 40 }))
    .map(([seg, tail]) => JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'cdk deploy ' + seg + tail } } })),
);

test('P5: Antigravity verdicts are always pure-ASCII JSON envelopes with an allow/deny decision', t => {
  const cwd = project(t);
  property(t, antigravityPayload, payload => {
    const result = verdict(cwd, payload, 'antigravity');
    assert.equal(result.exitCode, 0);
    assert.ok(/^[\x20-\x7e]*\n$/.test(result.stdout), 'pure printable ASCII terminated by a newline');
    const body = JSON.parse(result.stdout);
    assert.ok(body.decision === 'allow' || body.decision === 'deny');
    assert.equal(body.decision === 'allow', result.allowed);
  }, { runs: 400 });
});

test('P5: Antigravity verdict envelopes always fit in PIPE_BUF (512 bytes)', t => {
  const cwd = project(t);
  for (const suffix of ['a'.repeat(308), 'é'.repeat(52), '"\\😀'.repeat(100)]) {
    const payload = JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: '.forge/evidence/' + suffix, CodeContent: 'x' } } });
    const {stdout} = verdict(cwd, payload, 'antigravity');
    assert.ok(Buffer.byteLength(stdout) <= PIPE_BUF);
    assert.match(JSON.parse(stdout).reason, /^CONTROL_PLANE_TAMPERING/);
  }
  property(t, antigravityPayload, payload => {
    const result = verdict(cwd, payload, 'antigravity');
    assert.ok(Buffer.byteLength(result.stdout) <= PIPE_BUF, `envelope is ${Buffer.byteLength(result.stdout)} bytes: ${result.stdout}`);
  }, { runs: 400 });
});

// ---------------------------------------------------------------------------------------------------
// Isolation preflight: untracked .env* files
// ---------------------------------------------------------------------------------------------------

const ALWAYS_LIVE = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AZURE_CLIENT_SECRET', 'PGPASSWORD',
  'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDFLARE_API_TOKEN', 'VERCEL_TOKEN', 'ARM_CLIENT_SECRET', 'KUBECONFIG', 'MYSQL_PWD'];
const URL_VARS = ['DATABASE_URL', 'DIRECT_URL', 'POSTGRES_URL', 'MYSQL_URL', 'MONGODB_URI', 'REDIS_URL'];
const secret = stringOf(ALNUM, { minLength: 20, maxLength: 40 });
const liveCredential: Arbitrary<{ name: string; value: string; secret: string }> = oneOf(
  tuple(elements(...ALWAYS_LIVE), secret).map(([n, s]) => ({ name: n, value: s, secret: s })),
  tuple(elements(...URL_VARS), elements('postgres', 'mysql', 'mongodb', 'redis'), name, secret)
    .map(([n, scheme, h, s]) => ({ name: n, value: scheme + '://svc:' + s + '@' + h + '.prod.example.com:5432/app', secret: s })),
  secret.map(s => ({ name: 'AWS_PROFILE', value: 'prod-' + s, secret: s })),
);
const inertCredential = oneOf(
  tuple(elements(...URL_VARS), elements('localhost', '127.0.0.1', '[::1]')).map(([n, h]) => n + '=postgres://dev@' + h + '/app'),
  elements(...ALWAYS_LIVE).map(n => n + '='),
  elements('AWS_PROFILE=forge-ro', 'AWS_PROFILE=', 'NODE_ENV=production', 'FEATURE_FLAG=on', '# AWS_SECRET_ACCESS_KEY=commented'),
);
const envFile = record({
  dir: elements('', 'packages/api/', 'services/worker/config/', 'node_modules/pkg/'),
  file: elements('.env', '.env.local', '.env.production', '.env.test', '.envrc'),
  quote: elements('', '"', "'"),
  live: liveCredential,
  noise: array(inertCredential, { maxLength: 4 }),
  position: int(0, 5),
  git: bool(),
});

test('P5: an untracked .env* holding a live credential always fails isolation without leaking its value', t => {
  property(t, envFile, c => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'forge-prop-env-')));
    try {
      if (c.git) execFileSync('git', ['init', '-q', cwd]);
      // dotenv semantics: a later assignment of the same name overrides the live one, so noise never reuses it.
      const noise = c.noise.filter(line => !line.startsWith(c.live.name + '='));
      const lines = [...noise];
      lines.splice(Math.min(c.position, lines.length), 0, c.live.name + '=' + c.quote + c.live.value + c.quote);
      const rel = c.dir + c.file;
      mkdirSync(dirname(join(cwd, rel)), { recursive: true });
      writeFileSync(join(cwd, rel), lines.join('\n') + '\n');
      const result = runIsolationPreflight(cwd, {});
      assert.equal(result.ok, false);
      // Seatbelt masks even newly generated dotenv fixtures inside scratch.
      let readable = true;
      try { closeSync(openSync(join(cwd, rel), 'r')); }
      catch (error) {
        if (!['EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        readable = false;
      }
      const masked = 'UNISOLATED_LIVE_CREDENTIALS: cannot inspect environment file ' + rel;
      const expected = readable ? 'UNISOLATED_LIVE_CREDENTIALS: ' + c.live.name + ' in ' + rel : masked;
      assert.ok(result.issues.includes(expected), JSON.stringify(result.issues));
      assert.ok(!JSON.stringify(result).includes(c.live.secret), 'the credential value never appears in issues');
      // Removing the credential clears a readable fixture; a masked file must still fail closed.
      writeFileSync(join(cwd, rel), noise.join('\n') + '\n');
      const clean = runIsolationPreflight(cwd, {});
      assert.deepEqual(clean.issues.filter(i => i.startsWith('UNISOLATED_LIVE_CREDENTIALS')), readable ? [] : [masked], JSON.stringify(clean.issues));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, { runs: 90 });
});
