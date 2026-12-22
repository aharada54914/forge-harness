import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { resolveHostCli } from '../../src/hostgen/host-cli.ts';
import { modelCliPath, runSandboxedCommand, which } from '../../src/packs/support.ts';
import { findBrowserBinary } from '../../src/packs/ui-pbt.ts';
import { verifySqlMigrations } from '../../src/packs/sql.ts';
import { runWindowsSandbox } from '../../src/packs/windows-sandbox.ts';
import { evaluatePostToolHook } from '../../src/security/plankton-hook.ts';
import { harness, put, schema } from './fixtures.ts';

const win = process.platform === 'win32';
const nativeName = (name: string) => name + (win ? '.exe' : '');
function fixture(t: TestContext, changeCwd = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'forge-path-')));
  const cwd = process.cwd();
  if (changeCwd) process.chdir(root);
  t.after(() => { if (changeCwd) process.chdir(cwd); fs.rmSync(root, {recursive:true,force:true}); });
  return root;
}
function file(root: string, name: string) {
  const path = put(root, name, 'fixture');
  fs.chmodSync(path, 0o700);
  return path;
}
function pathEnv(t: TestContext, ...entries: string[]) {
  const old = process.env.PATH;
  process.env.PATH = entries.join(delimiter);
  t.after(() => { if (old === undefined) delete process.env.PATH; else process.env.PATH = old; });
}

test('support which skips empty entries but accepts relative entries and existence (including directories)', t => {
  const root = fixture(t,true);
  const bin = nativeName('forge-probe');
  fs.mkdirSync(join(root, bin));
  pathEnv(t, '', '.', '');
  assert.equal(which('forge-probe'), true);
  assert.equal(which('forge-absent'), false);
  process.env.PATH = '';
  assert.equal(which('forge-probe'), false);
});

test('the model CLI PATH holds real directories outside the project and scratch space', t => {
  const root = fixture(t);
  const project = join(root,'project'), scratch = join(root,'scratch'), link = join(project,'link'), out = join(root,'out');
  for (const dir of [project, scratch, join(project,'bin')]) fs.mkdirSync(dir,{recursive:true});
  // Node itself can live in the temporary directory, so trust a directory that never does.
  const node = dirname(fs.realpathSync.native(process.execPath)), trusted = fs.realpathSync.native(win ? process.env.SystemRoot! : '/usr/bin');
  fs.symlinkSync(trusted,link,'junction');
  fs.symlinkSync(join(project,'bin'),out,'junction');
  pathEnv(t, 'node_modules/.bin', join(project,'bin'), out, scratch, join(root,'missing'), link);
  assert.deepEqual(modelCliPath({cwd:project},root).split(delimiter),[node,trusted]);
});

test('a model CLI script never runs a project-owned node', {skip:win && 'Windows starts scripts with process.execPath'}, async t => {
  const root = fixture(t);
  const project = join(root,'project'), home = join(root,'home');
  fs.mkdirSync(home);
  const planted = put(project,'node_modules/.bin/node','#!/bin/sh\necho PLANTED\n');
  fs.chmodSync(planted,0o700);
  const run = () => runSandboxedCommand(['/usr/bin/env','node','-p','process.execPath'], {cwd:project, readOnlyWorktree:true,
    requireOsSandbox:true, denyWriteDirs:[project], allowModelCliAccess:true, env:{FORGE_EVALUATOR_HOME:home}, timeoutMs:20_000});
  for (const entry of [dirname(planted), 'node_modules/.bin']) {
    pathEnv(t, entry, '/usr/bin', '/bin');
    const result = await run();
    assert.equal(result.exitCode,0,result.stderr);
    assert.equal(fs.realpathSync.native(result.stdout.trim()),fs.realpathSync.native(process.execPath));
  }
});

test('host CLI rejects relative entries, project-owned executables and directories', t => {
  const root = fixture(t,true);
  const owned = file(root, 'project/' + nativeName('git'));
  const external = file(root, 'external/' + nativeName('git'));
  fs.mkdirSync(join(root, 'directory', nativeName('git')), {recursive:true});
  pathEnv(t, relative(process.cwd(), dirname(external)), dirname(owned), join(root,'directory'));
  assert.equal(resolveHostCli('git', [dirname(owned)]), undefined);
  process.env.PATH += delimiter + (win ? '"' + dirname(external) + '"' : dirname(external));
  assert.deepEqual(resolveHostCli('git', [dirname(owned)]), [external]);
});

test('browser lookup keeps PATH order, name order and executable checks', t => {
  const root = fixture(t);
  const a = file(root, 'a/chromium'), b = file(root, 'b/google-chrome');
  fs.mkdirSync(join(root,'a','google-chrome'));
  const access = fs.accessSync;
  const mock = t.mock.method(fs, 'accessSync', (path: fs.PathLike, mode?: number) => {
    if (typeof path !== 'string' || !path.startsWith(root)) throw Error('external browser');
    access(path, mode);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(findBrowserBinary({PATH: [dirname(a), dirname(b)].join(delimiter)}), a);
  assert.equal(findBrowserBinary({PATH:'', FORGE_CHROME_BIN:join(root,'absent')}), null);
});

test('SQL verifier keeps bare files before PATHEXT and permits relative PATH entries', async t => {
  const root = fixture(t,true);
  const contract = schema('sql-contract').examples[0];
  const path = put(root,'db/sql-contract.yaml',contract);
  put(root,'db/migrations/001.sql','CREATE TABLE public.invoices (id integer, memo text);');
  put(root,contract.mutation_check_ref,['role','execution-limits'].map(category => JSON.stringify({id:category,category,target:'public.invoices',expected_failing_test:category})).join('\n'));
  const bare = file(root,'tools/forge-verifier');
  file(root,'tools/forge-verifier.exe');
  pathEnv(t, relative(process.cwd(), dirname(bare)));
  const read = fs.readFileSync;
  const mock = t.mock.method(fs,'readFileSync', ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (path === bare) throw Error('selected bare verifier');
    return Reflect.apply(read, fs, [path, ...args]);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = await verifySqlMigrations(path,undefined,harness,{verifierCommand:'forge-verifier'});
  assert.equal(result.status,'BLOCKED');
  assert.ok(result.findings.some(f => f.code === 'SQL_VERIFICATION_BLOCKED' && f.message.includes('selected bare verifier')), JSON.stringify(result.findings));
});

test('Windows sandbox lookup rejects relative PATH and .cmd, accepts only a native executable', async t => {
  const root = fixture(t,true), cwd = join(root,'project');
  fs.mkdirSync(cwd);
  const exe = file(root,'native/forge-probe.exe');
  const cmd = file(root,'shim/forge-probe.cmd');
  pathEnv(t, relative(process.cwd(), dirname(exe)), dirname(cmd));
  const run = () => runWindowsSandbox(['forge-probe'],{cwd,readOnlyWorktree:true},cwd,{});
  await assert.rejects(run,/Cannot resolve native executable/);
  process.env.PATH += delimiter + (win ? '"' + dirname(exe) + '"' : dirname(exe));
  await assert.rejects(run,/Conflicting Windows write grant/);
});

test('Plankton prioritizes local .bin and rejects relative PATH and command shims', t => {
  const root = fixture(t,true), cwd = join(root,'project');
  put(cwd,'forge.config.json',JSON.stringify({schema:'forge-config/v1',stacks:['ts-biome-oxlint'],plankton:{autoFormat:false}}));
  put(cwd,'a.ts','export {};');
  const local = file(cwd,'node_modules/.bin/' + nativeName('biome'));
  const external = file(root,'external/' + nativeName('biome'));
  file(root,'relative/' + nativeName('oxlint'));
  file(root,'external/oxlint.cmd');
  pathEnv(t,relative(process.cwd(),join(root,'relative')),dirname(external));
  const calls: string[] = [];
  const mock = t.mock.method(cp,'spawnSync', ((...args: Parameters<typeof cp.spawnSync>) => {
    const argv = args[1] as string[];
    calls.push(JSON.parse(argv.at(-1)!).argv[0]);
    return {status:0,stdout:'{}',stderr:'',pid:1,output:[],signal:null};
  }) as unknown as typeof cp.spawnSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const run = () => evaluatePostToolHook(JSON.stringify({tool_name:'Write',tool_input:{file_path:'a.ts'}}),{cwd,harnessRoot:harness});
  run();
  assert.deepEqual(calls,[local]);
  fs.unlinkSync(local);
  calls.length = 0;
  run();
  assert.deepEqual(calls,[external]);
});

test('PATH candidates model both platforms, quoted directories, empty entries and explicit extension policies', async () => {
  const {pathCandidates} = await import('../../src/hostgen/executable-path.ts');
  assert.deepEqual(pathCandidates('tool',{platform:'win32',env:{PATH:';"C:\\Program Files\\bin";relative;;D:\\tools',PATHEXT:'.CMD;.EXE'}}),
    ['C:\\Program Files\\bin\\tool.CMD','C:\\Program Files\\bin\\tool.EXE','relative\\tool.CMD','relative\\tool.EXE','D:\\tools\\tool.CMD','D:\\tools\\tool.EXE']);
  assert.deepEqual(pathCandidates('tool',{platform:'win32',env:{PATH:';"C:\\bin";relative;D:\\tools',PATHEXT:'.CMD'},absoluteOnly:true,extensions:['.exe']}),
    ['C:\\bin\\tool.exe','D:\\tools\\tool.exe']);
  assert.deepEqual(pathCandidates(['chrome','chromium'],{platform:'linux',env:{PATH:':/a:rel::/b',PATHEXT:'.EXE'}}),
    ['/a/chrome','/a/chromium','rel/chrome','rel/chromium','/b/chrome','/b/chromium']);
  assert.deepEqual(pathCandidates('tool',{platform:'linux',env:{}}),[]);
  assert.deepEqual(pathCandidates('tool',{platform:'win32',env:{PATH:'C:\\bin'}}),['C:\\bin\\tool.EXE','C:\\bin\\tool.CMD']);
});

test('macOS review prefers the app and refuses writable PATH copies without it', async t => {
  const {resolveReviewCodex} = await import('../../src/ledger/codex-review.ts');
  const bundle = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  const root = fixture(t), project = join(root,'project');
  fs.mkdirSync(project);
  const denied = file(root,'.npm-global/bin/' + nativeName('codex'));
  const planted = file(root,'.local/state/claude/bin/' + nativeName('codex'));
  const first = file(root,'.local/bin/' + nativeName('codex'));
  const second = file(root,'.nvm/bin/' + nativeName('codex'));
  pathEnv(t,dirname(denied),dirname(planted),dirname(first),dirname(second));
  const {reviewExcludedRoots} = await import('../../src/packs/support.ts');
  assert.ok(reviewExcludedRoots(root).includes(dirname(dirname(planted))));
  let installed = true;
  const exists = fs.existsSync;
  const mock = t.mock.method(fs,'existsSync', (path: fs.PathLike) => path === bundle ? installed : exists(path));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(resolveReviewCodex([project],'darwin',root),[bundle]);
  installed = false;
  if (process.platform !== 'darwin') {
    assert.deepEqual(resolveReviewCodex([project],'darwin',root),[first]);
    fs.unlinkSync(first);
    assert.deepEqual(resolveReviewCodex([project],'darwin',root),[second]);
    fs.unlinkSync(second);
  }
  // On macOS the entire fixture lives below /private/tmp.
  assert.equal(resolveReviewCodex([project],'darwin',root),undefined);
  assert.deepEqual(resolveReviewCodex([project],'linux',root),[denied]);
});
