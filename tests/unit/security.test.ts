import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ForgeError } from '../../src/contracts.ts';
import { stagePeerRuntime } from '../../src/daemon/peer-credentials.ts';
import { runSandboxedCommand, safeEnv, seatbeltActive } from '../../src/packs/support.ts';
import { validBrokerSocket } from '../../src/packs/seatbelt-broker.ts';
import { planAndValidateCloud } from '../../src/packs/cloud.ts';
import { runIsolationPreflight, scanAntiAlibi } from '../../src/security/hook-guard.ts';
import { activeWaiver, executableCode, snippetSha256, waiverErrors } from '../../src/security/anti-alibi.ts';
import { hasWaiverReview } from '../../src/security/waiver-review.ts';
import { jcsSha256, sha256Hex } from '../../src/pure/jcs.ts';
import { harness, put, reviewSigner, reviewTrust, schema, tempRepo } from './fixtures.ts';

const BOUNDARY_UNAVAILABLE = 'ISOLATION_BOUNDARY_UNAVAILABLE: kernel write-deny probe failed';

function signWaiver(t: TestContext, root: string, waiver: {approved_by: string}, teams: string[] = [], fields: Record<string, unknown> = {}) {
  const role = 'github-pr-review';
  const ownerFile = existsSync(join(root,'.github/CODEOWNERS')) ? '.github/CODEOWNERS' : 'CODEOWNERS';
  const git = (...args: string[]) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
  if (!('approved_commit_sha' in fields) || !existsSync(join(root,'.git'))) {
    if (!existsSync(join(root,'.git'))) git('init', '-qb', 'main');
    git('add', ownerFile);
    git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','Ownership policy','--allow-empty');
  }
  const head = git('rev-parse', 'HEAD');
  const review = {role, mechanism: role, pr_number: 42, review_id: 712, approver: waiver.approved_by,
    approver_teams: teams, base_commit_sha: head, approved_commit_sha: head, base_branch: 'main',
    branch_protection: {require_code_owner_reviews:true, required_approving_review_count:1},
    codeowners_sha256: sha256Hex(readFileSync(join(root,ownerFile))), waivers_sha256: jcsSha256(waiver), verified: true, ...fields};
  const public_key = reviewSigner(t, root)(JSON.parse(JSON.stringify(review)));
  put(root, '.forge/approvers.json', {approvers:{['@' + waiver.approved_by]:{public_key}}});
  return JSON.parse(readFileSync(join(root, 'changes/CHG-001/reviews', role + '.json'), 'utf8'));
}

async function sandboxAvailable(cwd: string): Promise<boolean> {
  if (process.platform === 'darwin') return existsSync('/usr/bin/sandbox-exec');
  if (process.platform === 'linux') return existsSync('/usr/bin/bwrap');
  if (process.platform !== 'win32') return false;
  try {
    const control = await runSandboxedCommand([process.execPath, '-e', 'process.stdout.write("control")'], {cwd});
    assert.equal(control.exitCode, 0, control.stderr);
    assert.equal(control.stdout, 'control');
    return true;
  } catch (error) {
    if (process.env.FORGE_TEST_REQUIRE_WINDOWS_SANDBOX === '1' ||
        !(error instanceof ForgeError) || error.code !== 'SANDBOX_UNAVAILABLE') throw error;
    return false;
  }
}

const touch = (file: string) => process.platform === 'win32'
  ? [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "")', file]
  : ['/usr/bin/touch', file];

test('kernel sandbox permits a native write inside the worktree and denies a sibling write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-contract-'));
  const cwd = join(dir, 'work');
  mkdirSync(cwd);
  try {
    const invoke = (file: string) => runSandboxedCommand(touch(file), {cwd, requireOsSandbox: true});
    if (!await sandboxAvailable(cwd)) {
      await assert.rejects(invoke('inside'), {code: 'SANDBOX_UNAVAILABLE', exitCode: 2});
      return;
    }
    const control = await invoke('inside');
    assert.equal(control.exitCode, 0, control.stderr);
    assert.ok(existsSync(join(cwd, 'inside')));
    const denied = await invoke(join(dir, 'outside'));
    assert.notEqual(denied.exitCode, 0);
    assert.match(denied.stderr, /permitted|denied|read-only/i);
    assert.equal(existsSync(join(dir, 'outside')), false);
    const nested = join(cwd, 'stack');
    mkdirSync(nested);
    const protectedFile = join(nested, '.env.fixture');
    writeFileSync(protectedFile, 'synthetic sandbox fixture');
    const countBytes = process.platform === 'win32'
      ? [process.execPath, '-e', 'console.log(require("node:fs").readFileSync(process.argv[1]).length)', protectedFile]
      : ['/usr/bin/wc', '-c', protectedFile];
    const protectedRead = await runSandboxedCommand(countBytes, {cwd, requireOsSandbox: true});
    if (process.platform === 'linux' && protectedRead.exitCode === 0) {
      // Some kernels allow reading the empty /dev/null bind; nodev mounts deny the open.
      assert.match(protectedRead.stdout.trimStart(), /^0\s/);
    } else {
      assert.equal(protectedRead.stdout, '');
      assert.notEqual(protectedRead.exitCode, 0);
      assert.match(protectedRead.stderr, /permitted|denied|ENOENT/i);
    }
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('Seatbelt verification runs in the source worktree with only scratch writable', {skip: process.platform !== 'darwin'}, async t => {
  const cwd = tempRepo(t);
  const command = ['test . -ef "$1" && test "$TMPDIR" = "$HOME"',
    'touch "$TMPDIR/output" && ! touch "$PWD/output"'].join(' && ');
  const result = await runSandboxedCommand(['/bin/sh', '-c', command, 'verify', cwd],
    {cwd, readOnlyWorktree:true, isolatedInputs:true});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(existsSync(join(cwd, 'output')), false);
});

test('Seatbelt shuts down a background daemon before removing its scratch', {skip:process.platform !== 'darwin'}, async t => {
  const cwd = tempRepo(t);
  const result = await runSandboxedCommand([process.execPath, join(harness,'bin/forge.mjs'), 'daemon','start'], {cwd});
  assert.equal(result.exitCode,0,result.stderr);
  const {socketPath} = JSON.parse(result.stdout);
  assert.equal(existsSync(socketPath),false);
  assert.equal(existsSync(join(cwd,'.forge/run/socket.path')),false);
});

test('nested sandboxes retain outer file masks, denied writes and disabled IP loopback', {
  skip:process.platform !== 'darwin' && !(process.platform === 'linux' && existsSync('/usr/bin/bwrap')),
}, async t => {
  const root = tempRepo(t);
  put(root, '.forge/cache/private', 'synthetic runtime input');
  put(root, 'nested.mjs', [
    "import assert from 'node:assert/strict';",
    "import {join} from 'node:path';",
    "import {runSandboxedCommand as run} from " + JSON.stringify(join(harness, 'src/packs/support.ts')) + ";",
    "const root = process.cwd(), work = process.env.TMPDIR;",
    "if (process.platform === 'linux') assert.equal(process.permission.has('fs.read', '/usr/bin/bwrap'), false);",
    "await assert.rejects(run(['/usr/bin/true'], {cwd:root}), {code:'SANDBOX_UNAVAILABLE'});",
    "const opts = {cwd:work, allowedReadDirs:[root], allowLocalhost:true};",
    "assert.equal((await run(['/usr/bin/touch','permitted'],opts)).exitCode,0);",
    "assert.notEqual((await run(['/bin/cat',join(root,'.forge/cache/private')],opts)).exitCode,0);",
    "assert.notEqual((await run(['/usr/bin/touch',join(root,'denied')],opts)).exitCode,0);",
    `const listen = "require('net').createServer().on('error',e=>process.exit(e.code==='EPERM'?0:2)).listen(0,'127.0.0.1',()=>process.exit(1))";`,
    "const ip = await run([process.execPath,'-e',listen],opts);",
    "assert.equal(ip.exitCode,0,ip.stderr);",
    "await assert.rejects(run(['/usr/bin/true'], {...opts,allowModelCliAccess:true}), {code:'SANDBOX_UNAVAILABLE'});",
  ].join('\n'));
  const result = await runSandboxedCommand([process.execPath, 'nested.mjs'], {cwd:root, allowedReadDirs:[harness],
    readOnlyWorktree:true, isolatedInputs:true, denyLoopback:true});
  assert.equal(result.exitCode,0,result.stderr);
});

test('Linux mask checker refuses an unexpected mounted inode before running the command', {skip:process.platform !== 'linux'}, async t => {
  const peer = stagePeerRuntime()!;
  t.after(() => peer.close());
  const dir = tempRepo(t), marker = join(dir, 'ran'), mask = put(dir, 'mask', '');
  const st = statSync(mask, {bigint:true});
  const check = (...specs: string[]) => spawnSync(join(peer.dir, 'forge-peercred-check'),
    [...specs.flatMap(spec => ['--verify-mask', spec]), '--', '/usr/bin/touch', marker], {encoding:'utf8'});
  symlinkSync(dir, join(dir, 'alias'));
  for (const spec of [`${st.dev}:${st.ino + 1n}:f:${mask}`, `${st.dev}:${st.ino}:d:${mask}`, `${st.dev}:${st.ino}:f:${join(dir, 'alias/mask')}`]) {
    const refused = check(spec);
    assert.equal(refused.status, 95, spec);
    assert.equal(refused.stderr, 'FORGE_MASK_IDENTITY_MISMATCH\n');
    assert.equal(existsSync(marker), false);
  }
  if (process.getuid!() !== 0) {
    const sealed = join(dir, 'sealed');
    put(sealed, 'inner', '');
    const seal = statSync(sealed, {bigint:true});
    chmodSync(sealed, 0);
    try {
      assert.equal(check(`0:0:f:${join(sealed, 'inner')}`).status, 95);
      assert.equal(check(`${seal.dev}:${seal.ino}:d:${sealed}`, `0:0:f:${join(sealed, 'inner')}`).status, 0);
    } finally { chmodSync(sealed, 0o700); }
    rmSync(marker);
  }
  const accepted = check(`${st.dev}:${st.ino}:f:${mask}`);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(existsSync(marker), true);
  if (existsSync('/usr/bin/bwrap')) {
    const forged = ['/bin/sh', '-c', 'echo FORGE_MASK_IDENTITY_MISMATCH >&2; exit 95'];
    await assert.rejects(runSandboxedCommand(forged, {cwd:dir, requireOsSandbox:true}), {code:'SANDBOX_UNAVAILABLE', exitCode:2});
  }
});

test('Linux isolation preflight refuses bwrap without descriptor binds', {
  skip:process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') || process.env.FORGE_OS_SANDBOX_ACTIVE === '1',
}, t => {
  const cwd = tempRepo(t);
  const mock = put(tempRepo(t), 'old-bwrap.mjs', [
    "import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';",
    "const spawn = cp.spawnSync; cp.spawnSync = (exe,args,opts) => {",
    "  const option = process.env.OLD_BWRAP && exe === '/usr/bin/bwrap' && args.includes(process.env.OLD_BWRAP);",
    "  return option ? {status:1,stdout:'',stderr:'bwrap: Unknown option ' + process.env.OLD_BWRAP} : spawn(exe,args,opts); };",
    "syncBuiltinESMExports();",
  ].join('\n'));
  const probe = 'import {runIsolationPreflight} from ' + JSON.stringify(join(harness, 'src/security/hook-guard.ts')) +
    '; console.log(JSON.stringify(runIsolationPreflight(process.cwd(), {}, true).issues));';
  const unavailable = (flag: string) => {
    const child = spawnSync(process.execPath, ['--import', mock, '--input-type=module', '-e', probe],
      {cwd, encoding:'utf8', env:{PATH:process.env.PATH, HOME:process.env.HOME, ...(flag ? {OLD_BWRAP:flag} : {})}});
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout).includes(BOUNDARY_UNAVAILABLE);
  };
  assert.equal(unavailable(''), false);
  assert.equal(unavailable('--bind-fd'), true);
  assert.equal(unavailable('--ro-bind-fd'), true);
});

test('Linux isolation preflight verifies live inherited broker enforcement', {
  skip:process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') || process.env.FORGE_OS_SANDBOX_ACTIVE === '1',
}, async t => {
  const cwd = tempRepo(t);
  const dir = realpathSync(mkdtempSync('/tmp/fg-dead-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  chmodSync(dir, 0o700);
  const deadSock = join(dir, 'b.sock');
  const listen = "const [file] = process.argv.slice(1); require('net').createServer().listen(file, () => {" +
    " require('fs').chmodSync(file, 0o600); process.exit(0); });";
  assert.equal(spawnSync(process.execPath, ['-e', listen, deadSock]).status, 0);
  assert.equal(validBrokerSocket(deadSock), true);
  const issues = (env: NodeJS.ProcessEnv) => runIsolationPreflight(cwd, env, true).issues;
  assert.ok(issues({FORGE_OS_SANDBOX_ACTIVE:'1', FORGE_SANDBOX_BROKER_SOCK:deadSock}).includes(BOUNDARY_UNAVAILABLE));
  assert.ok(issues({FORGE_OS_SANDBOX_ACTIVE:'1'}).includes(BOUNDARY_UNAVAILABLE));
  const inner = 'import {runIsolationPreflight} from ' + JSON.stringify(join(harness, 'src/security/hook-guard.ts')) +
    '; console.log(JSON.stringify(runIsolationPreflight(process.cwd(), process.env, true).issues));';
  const live = await runSandboxedCommand([process.execPath, '--input-type=module', '-e', inner], {cwd, requireOsSandbox:true});
  assert.equal(live.exitCode, 0, live.stderr);
  assert.equal(JSON.parse(live.stdout).includes(BOUNDARY_UNAVAILABLE), false, live.stdout);
});

test('cloud validation isolates the project synth executable and preserves its verified output', async t => {
  const cwd = tempRepo(t);
  const intent = schema('cloud-intent').examples.find((entry: {provider: string}) => entry.provider === 'aws');
  put(cwd, intent.stack_path + '/cloud-intent.yaml', intent);
  put(cwd, 'package-lock.json', {});
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['-c','user.name=test','-c','user.email=fixture@example.invalid','commit','-qm','cloud fixture'], { cwd });
  const outside = join(cwd, 'outside-synth-output');
  const [program, ...args] = touch(outside);
  put(cwd, 'node_modules/aws-cdk/bin/cdk', [
    "const {spawnSync} = require('node:child_process');",
    "const {writeFileSync} = require('node:fs');",
    "const {join} = require('node:path');",
    "const child = spawnSync(..." + JSON.stringify([program, args]) + ");",
    "if (child.error || child.status === 0) process.exit(19);",
    "writeFileSync(join(process.argv.at(-1), 'unit.template.json'), '{}');",
  ].join('\n'));
  const result = await planAndValidateCloud(cwd, harness, {mode: 'validate'});
  assert.equal(existsSync(outside), false);
  if (!await sandboxAvailable(cwd)) {
    assert.ok(result.diagnostic.findings.some(f => f.code === 'CLOUD_SYNTH_FAILED'));
    return;
  }
  assert.equal(result.diagnostic.status, 'PASS', JSON.stringify(result.diagnostic.findings));
  assert.ok(existsSync(join(cwd, '.forge/synth', intent.unit_id, 'unit.template.json')));
});

test('sandboxed node test workers discover default and explicit files and inherit kernel isolation', async t => {
  const dir = tempRepo(t);
  const cwd = join(dir, 'app');
  mkdirSync(cwd);
  const file = 'application.test.js';
  const outside = join(dir, 'outside-node-test');
  const [program, ...args] = touch(outside);
  put(cwd, file, [
    "const test = require('node:test'), assert = require('node:assert/strict');",
    "const {spawnSync} = require('node:child_process');",
    "test('application', () => {",
    "  if (process.platform !== 'win32') assert.ok(process.permission);",
    "  else assert.throws(() => require('node:fs').writeFileSync(" + JSON.stringify(outside) + ", ''), {code:/^(EPERM|EACCES|ENOENT)$/});",
    "  const child = spawnSync(..." + JSON.stringify([program, args]) + ");",
    "  assert.equal(child.error, undefined);",
    "  assert.notEqual(child.status, 0);",
    "});",
  ].join('\n'));
  const run = (paths: string[]) => runSandboxedCommand([process.execPath, '--test', ...paths], {cwd, requireOsSandbox: true});
  if (!await sandboxAvailable(cwd)) {
    await assert.rejects(run([]), {code:'SANDBOX_UNAVAILABLE', exitCode:2});
    return;
  }
  for (const paths of [[], [file]]) {
    const result = await run(paths);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /tests 1/);
    assert.match(result.stdout, /pass 1/);
    assert.equal(existsSync(outside), false);
  }
});

test('preflight checks tracked environment paths without opening their contents', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'preflight-contract-'));
  const file = join(cwd, '.env.local');
  try {
    execFileSync('git', ['init', '-qb', 'main'], {cwd});
    if (process.platform === 'win32') symlinkSync(join(cwd,'absent-target'), file, 'junction');
    else symlinkSync('absent-target', file);
    assert.ok(runIsolationPreflight(cwd, {}).issues.some(i => i.includes('cannot inspect environment file .env.local')));
    if (process.platform === 'win32') {
      rmSync(file);
      writeFileSync(file, '');
    }
    execFileSync('git', ['add', '-f', '--', '.env.local'], {cwd});
    assert.ok(runIsolationPreflight(cwd, {}).issues.some(i => i.includes('tracked environment file .env.local')));
    const live = runIsolationPreflight(cwd, {AWS_PROFILE: 'non-sandbox'});
    assert.ok(live.issues.some(i => i.includes('AWS_PROFILE in process environment')));
    assert.ok(live.issues.every(i => !i.includes('non-sandbox')));
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});

test('Antigravity preflight verifies the effective inherited Seatbelt policy', {skip:process.platform !== 'darwin'}, async t => {
  const cwd = realpathSync(tempRepo(t));
  const init = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'init', cwd], {cwd, encoding:'utf8'});
  assert.equal(init.status, 0, init.stderr);
  for (const dir of ['.codex', '.claude', '.github/hooks']) rmSync(join(cwd, dir), {recursive:true, force:true});
  const probe = [
    'import {seatbeltActive} from ' + JSON.stringify(join(harness, 'src/packs/support.ts')) + ';',
    'import {runIsolationPreflight} from ' + JSON.stringify(join(harness, 'src/security/hook-guard.ts')) + ';',
    'console.log(JSON.stringify({active:seatbeltActive(), ...runIsolationPreflight(process.cwd(), {AGY_TEST:"1"})}));',
  ].join('\n');
  const argv = [process.execPath, '--input-type=module', '-e', probe];
  const check = (output: string, ok: boolean) => {
    const result = JSON.parse(output);
    assert.equal(result.active, true);
    assert.deepEqual(result.issues, ok ? [] : ['ISOLATION_BOUNDARY_UNAVAILABLE: kernel write-deny probe failed']);
    assert.equal(result.ok, ok);
  };
  if (!seatbeltActive()) {
    const hooks = realpathSync(join(cwd, '.forge/hooks'));
    const control = '(deny file-write* (subpath ' + JSON.stringify(hooks) + '))';
    const read = '(deny file-read-data (regex #"/[.]env[^/]*$"))';
    const scratch = realpathSync(tempRepo(t));
    const outside = '(deny file-write* (require-all (subpath "/private/tmp") (require-not (subpath ' +
      JSON.stringify(scratch) + '))))';
    const before = readdirSync(hooks).sort();
    for (const [rules, ok] of [['', false], [control, false], [control + read, false], [control + read + outside, true]] as const) {
      const child = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)' + rules, ...argv],
        {cwd, env:{PATH:process.env.PATH, TMPDIR:scratch}, encoding:'utf8', timeout:15000});
      assert.equal(child.status, 0, child.stderr);
      check(child.stdout, ok);
      assert.deepEqual(readdirSync(hooks).sort(), before);
    }
  }
  const broker = await runSandboxedCommand(argv, {cwd, allowedReadDirs:[harness], requireOsSandbox:true});
  assert.equal(broker.exitCode, 0, broker.stderr);
  check(broker.stdout, true);
});

test('overdrive checks a registered deny verdict, kernel boundary and untracked credentials before granting autonomy', t => {
  const cwd = tempRepo(t);
  const cli = join(harness,'bin/forge.mjs');
  const env = safeEnv(tempRepo(t));
  // Retain the enclosing sandbox's broker context when the complete suite runs under verify.
  const init = spawnSync(process.execPath,[cli,'init',cwd],{cwd,encoding:'utf8'});
  assert.equal(init.status,0,init.stdout + init.stderr);
  for (const dir of ['.codex','.claude','.github/hooks']) rmSync(join(cwd,dir),{recursive:true,force:true});
  assert.deepEqual(runIsolationPreflight(cwd,{}).issues,[]);
  const mock = put(tempRepo(t),'fault.mjs', [
    "import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';",
    "const spawn = cp.spawnSync; cp.spawnSync = (exe,args,opts) => {",
    "if (process.env.PROBE_FAULT === 'kernel' && (exe.endsWith('/sandbox-exec') || exe.endsWith('/bwrap') || exe.endsWith('/python3') || (process.platform === 'win32' && args[2]?.includes('runSandboxedCommand')))) return {status:1,stderr:'',stdout:''};",
    "if (process.env.PROBE_FAULT === 'hook' && opts?.input?.includes('AGENTS.md')) return {status:0,stdout:'{}',stderr:''};",
    "return spawn(exe,args,opts); }; syncBuiltinESMExports();",
  ].join('\n'));
  const run = (fault: string) => {
    const child = spawnSync(process.execPath,['--import',pathToFileURL(mock).href,cli,'overdrive','Check fixture','--check','node --version','--json'],
      {cwd,encoding:'utf8',env:{...env,PROBE_FAULT:fault}});
    assert.equal(child.status,2,child.stdout + child.stderr);
    assert.equal(existsSync(join(cwd,'changes/CHG-001/state.json')),false);
    return JSON.parse(child.stdout);
  };
  assert.equal(run('hook').code,'HOOK_BYPASS_DETECTED');
  assert.equal(run('kernel').code,'ISOLATION_BOUNDARY_UNAVAILABLE');
  put(cwd,'sub/.env.local','PGPASSWORD=synthetic-fixture-only');
  const result = run('');
  assert.equal(result.code,'UNISOLATED_LIVE_CREDENTIALS');
  assert.ok(JSON.stringify(result).includes('sub/.env.local'));
  assert.doesNotMatch(JSON.stringify(result),/synthetic-fixture-only/);
  // The outer verification sandbox itself can deny opening the fixture.
  if (!process.env.FORGE_OS_SANDBOX_PROTECTED_ROOT) assert.match(JSON.stringify(result),/PGPASSWORD/);
});

test('scanner recognizes real casts, template expressions, directives and code blocks', () => {
  const lines = [
    'const s = "// @ts-ignore";',
    "const q = 'as any';",
    'const re = /[//]eslint-disable/;',
    'const t = `// workaround ${value as any}`;',
    'const n = (v as unknown) /* explanation */ as string;',
    '// @ts-expect-error CHG-002',
    '// @ts-expect-error',
    '/* biome-ignore lint */',
    '// workaround',
    '// const old = 5;',
    '// console.log(old);',
    '// return old;',
  ];
  assert.deepEqual(scanAntiAlibi('file.ts', lines.join('\n')).map(h => [h.line, h.rule]),
    [[4,'ALIBI_SUPPRESSION'],[5,'ALIBI_SUPPRESSION'],[7,'ALIBI_SUPPRESSION'],[8,'ALIBI_SUPPRESSION'],
      [9,'ALIBI_COMMENT'],[10,'COMMENTED_OUT_CODE'],[11,'COMMENTED_OUT_CODE'],[12,'COMMENTED_OUT_CODE']]);
});

test('diff scanner keeps lexical context and honors only unexpired path, rule and line matches', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'scan-contract-'));
  const accountArgs = reviewTrust(t);
  const cli = resolve(import.meta.dirname, '../../bin/forge.mjs');
  const file = join(cwd, 's.ts');
  const base = '// @ts-ignore\nconst text = `line\n';
  const run = () => {
    const result = spawnSync(process.execPath, [...accountArgs, cli, 'check-comments', '--diff', '--json'], {cwd, encoding:'utf8'});
    return JSON.parse(result.stdout).findings.map((f: {line:number}) => f.line);
  };
  try {
    execFileSync('git', ['init', '-qb', 'main'], {cwd});
    writeFileSync(file, base + 'end`;\n');
    execFileSync('git', ['add', 's.ts'], {cwd});
    execFileSync('git', ['-c','user.name=test','-c','user.email=test@invalid','commit','-qm','fixture'], {cwd});
    writeFileSync(file, base + '// eslint-disable\nend`;\nconst n = value as any;\n// @ts-ignore\n');
    assert.deepEqual(run(), [5, 6]);
    mkdirSync(join(cwd, '.forge'), {recursive:true});
    const waiver = {waiver_id:'W-1', path:'s.ts', line:5, rule:'ALIBI_SUPPRESSION', reason:'Generated binding lacks types upstream',
      tracking_id:'CHG-002', approved_by:'dana', approved_at:'2026-01-01T00:00:00Z', expires_at:'2099-01-01T00:00:00Z',
      snippet_sha256:snippetSha256('const n = value as any;')};
    writeFileSync(join(cwd, '.forge/waivers.json'), JSON.stringify([waiver,
      {...waiver,line:6,snippet_sha256:snippetSha256('// @ts-ignore'),expires_at:'2000-01-01'}]));
    put(cwd, 'CODEOWNERS', '/.forge/waivers.json @dana\n');
    assert.deepEqual(run(), [5, 6]);
    put(cwd, '.forge/approvals/W-1.json', signWaiver(t, cwd, waiver));
    assert.deepEqual(run(), [6]);
  } finally { rmSync(cwd, {recursive:true,force:true}); }
});

test('lexical scanners keep strings, raw strings and nested blocks out of comment findings across languages', () => {
  const rules = (file: string, text: string) => scanAntiAlibi(file, text).map(h => [h.line, h.rule]);
  assert.deepEqual(rules('job.py', 's = "# noqa"\nt = """\n# type: ignore\n"""\nx = 1  # noqa\n# workaround\n'),
    [[5, 'ALIBI_SUPPRESSION'], [6, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('report.sql', "select 'it''s -- hack' from t; -- workaround\n/* outer /* inner */ kludge */\nselect \"a--b\";\n"),
    [[1, 'ALIBI_COMMENT'], [2, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('main.go', 'var s = `// hack`\nvar r = \'/\'\n// workaround\n'), [[3, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('lib.rs', "fn f<'a>(x: &'a str) -> char { '/' } // hack\nlet s = r#\"// hack\"#;\n"), [[1, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('Main.java', 'String s = "/* hack */";\nchar c = \'"\';\n// workaround\n'), [[3, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('ci.yaml', "note: it's fine # workaround\nq: '# literal'\n"), [[1, 'ALIBI_COMMENT']]);
  assert.deepEqual(rules('run.sh', 'echo a#b ${#x}\necho "# no" # hack\n'), [[2, 'ALIBI_COMMENT']]);
  const separator = String.fromCharCode(0x2028);
  assert.deepEqual(rules('job.py', 'x = 1' + separator + '# workaround\n'), [[2, 'ALIBI_COMMENT']]);
});

test('PostgreSQL dollar strings and nested comments preserve subsequent comment positions', () => {
  const sql = ['SELECT $$ -- hack $$, $body$ /* hack */', '$other$ -- workaround', '$body$; -- hack',
    '/* outer /* inner */', '   workaround */', 'SELECT 1; -- workaround'].join('\r\n');
  assert.deepEqual(scanAntiAlibi('job.sql', sql).map(h => h.line), [3, 5, 6]);
  assert.doesNotMatch(executableCode('job.sql', sql), /hack|workaround/);
});

test('shell heredoc bodies are literals, including quoted terminators and tab stripping', () => {
  const sh = ['cat <<A <<-"B" # hack', '# hack', 'A', '\t# workaround', '\tB', "cat <<'END'",
    'test("data") # hack', 'END', 'echo "# hack" # workaround'].join('\n');
  for (const file of ['run.sh', 'run.bash', 'run.zsh']) {
    assert.deepEqual(scanAntiAlibi(file, sh).map(h => h.line), [1, 9]);
    assert.doesNotMatch(executableCode(file, sh), /test\(/);
    assert.deepEqual(scanAntiAlibi(file, 'echo $((1 << 2))\n# workaround').map(h => h.line), [2]);
    assert.deepEqual(scanAntiAlibi(file, ['cat <<A \\', '  # workaround', '# hack', 'A', '# hack'].join('\n'))
      .map(h => h.line), [2, 5]);
  }
});

test('YAML literal and folded scalars end on dedent, preserving real header and sibling comments', () => {
  for (const header of ['|', '|+', '|-', '>', '>+', '>-']) {
    const yaml = ['outer:', '  body: ' + header + ' # workaround', '    # hack', '',
      '      # hack', '  # workaround', '  sibling: info # hack'].join('\n');
    assert.deepEqual(scanAntiAlibi('job.yaml', yaml).map(h => h.line), [2, 6, 7]);
    assert.doesNotMatch(executableCode('job.yml', yaml), /hack|workaround/);
  }
});

test('waivers require human provenance, tracking, a current window and the exact source line', t => {
  const cwd = tempRepo(t);
  reviewTrust(t);
  const now = Date.parse('2026-06-01T00:00:00Z');
  const hit = scanAntiAlibi('s.ts', 'const n = value as any;\n')[0];
  const valid = {waiver_id:'W-7', path:'s.ts', rule:hit.rule, reason:'Upstream SDK publishes no types', tracking_id:'ORD-12',
    approved_by:'dana', approved_at:'2026-05-01T00:00:00Z', expires_at:'2026-07-01T00:00:00Z', snippet_sha256:hit.snippet_sha256};
  const active = (entry: unknown) => activeWaiver([entry], 's.ts', hit, now, cwd);
  assert.equal(active(valid), false, 'no CODEOWNERS');
  put(cwd, 'CODEOWNERS', '/.forge/waivers.json @dana\n');
  put(cwd, '.github/CODEOWNERS', '* @example/security\n/.forge/waivers.json @elsewhere\n');
  assert.equal(active({...valid, approval: signWaiver(t,cwd,valid,['@example/security'])}), false, 'last matching rule and preferred file');
  put(cwd, '.github/CODEOWNERS', '/.forge/ @example/security\n');
  for (const fields of [{branch_protection:{required_approving_review_count:1}}, {base_branch:'other'},
    {base_commit_sha:undefined}, {base_commit_sha:'a'.repeat(40)}, {approved_commit_sha:'a'.repeat(40)}, {codeowners_sha256:'0'.repeat(64)}]) {
    assert.equal(active({...valid,approval:signWaiver(t,cwd,valid,['@example/security'],fields)}),false);
  }
  const approval = signWaiver(t, cwd, valid, ['@example/security']);
  assert.equal(active(valid), false, 'name alone');
  assert.equal(active({...valid, approval: {...approval, signature: ''}}), false, 'unauthenticated attestation');
  assert.equal(active({...valid, reason: 'An entirely different exception', approval}), false, 'unsigned edit');
  assert.equal(active({...valid, approval: {...approval, review_id: 1}}), false, 'altered review');
  assert.equal(active({waiver: valid, approval}), true, 'inline attestation');
  put(cwd, '.forge/approvals/W-7.json', approval);
  assert.deepEqual(waiverErrors(valid, now, cwd), []);
  assert.equal(active(valid), true, 'external receipt');
  const rejected: Array<[string, Record<string, unknown>]> = [
    ['expired', {expires_at:'2026-05-15T00:00:00Z'}],
    ['agent approval', {approved_by:'claude'}],
    ['bot approval', {approved_by:'release-bot'}],
    ['forge approval', {approved_by:'Forge'}],
    ['future approval', {approved_at:'2026-12-01T00:00:00Z'}],
    ['invalid instant', {approved_at:'yesterday'}],
    ['short reason', {reason:'because'}],
    ['missing tracking', {tracking_id:'later'}],
    ['missing id', {waiver_id:''}],
    ['changed source', {snippet_sha256:snippetSha256('const n = other as any;')}],
  ];
  for (const [label, patch] of rejected) {
    const entry = {...valid, ...patch};
    assert.equal(active(entry), false, label);
    if (label !== 'changed source') assert.notDeepEqual(waiverErrors(entry, now, cwd), [], label);
  }
  assert.equal(active({...valid, path:'other.ts'}), false);
});

test('waiver reviews resolve the owning policy on the signed PR base', t => {
  const cwd = tempRepo(t);
  reviewTrust(t);
  const git = (...args: string[]) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
  const policy = '/.forge/waivers.json @alice\n';
  git('init', '-qb', 'main');
  put(cwd, 'CODEOWNERS', policy);
  git('add', 'CODEOWNERS');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','Base policy');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'pr-branch');
  put(cwd, '.github/CODEOWNERS', '/.forge/waivers.json @mallory\n');
  git('add', '.github/CODEOWNERS');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','PR policy');
  const approved_commit_sha = git('rev-parse','HEAD');
  git('checkout','-q','main');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','--allow-empty','-qm','Advance target');
  git('checkout','-q','pr-branch');
  const fields = {base_commit_sha:base, approved_commit_sha, codeowners_sha256:sha256Hex(policy)};
  for (const [approver, allowed] of [['mallory', false], ['alice', true]] as const) {
    const waiver = {approved_by:approver, base_commit_sha:base};
    const approval = signWaiver(t, cwd, waiver, [], fields);
    assert.equal(hasWaiverReview(cwd, waiver, approval), allowed);
  }
  const waiver = {approved_by:'mallory'};
  const fakeBase = git('rev-parse','HEAD');
  const approval = signWaiver(t, cwd, waiver, [], {base_commit_sha:fakeBase, approved_commit_sha});
  assert.equal(hasWaiverReview(cwd, waiver, approval), false, 'PR commit is unreachable from main');
  const owner = {approved_by:'alice'};
  const signed = signWaiver(t,cwd,owner,[],fields);
  git('update-ref','refs/remotes/origin/main',git('rev-parse','main'));
  git('branch','-D','main');
  assert.equal(hasWaiverReview(cwd,owner,signed),true,'remote target alone');
  git('update-ref','-d','refs/remotes/origin/main');
  assert.equal(hasWaiverReview(cwd,owner,signed),false,'missing target');
});
