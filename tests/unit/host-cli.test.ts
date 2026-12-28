import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';

test('plugin install uses the external CLI and passes the complete marketplace path as one argument', t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge host & 日本語-')));
  t.after(() => rmSync(temp, {recursive:true, force:true}));
  const harness = join(temp, 'project');
  const prefix = join(temp, 'global');
  mkdirSync(harness);
  mkdirSync(prefix);
  const source = resolve(import.meta.dirname, '../..');
  for (const item of ['forge-manifest.json', 'skills', 'agents', 'bin'])
    cpSync(join(source, item), join(harness, item), {recursive:true});

  const body = "console.log(JSON.stringify(process.argv.slice(2)))\n";
  if (process.platform === 'win32') {
    const pkg = join(prefix, 'node_modules', '@anthropic-ai', 'claude-code');
    mkdirSync(pkg, {recursive:true});
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({name:'@anthropic-ai/claude-code', bin:{claude:'cli.cjs'}}));
    writeFileSync(join(pkg, 'cli.cjs'), body);
    writeFileSync(join(prefix, 'claude.cmd'), '@exit /b 90\r\n');
    writeFileSync(join(harness, 'claude.exe'), 'project-local decoy');
  } else {
    writeFileSync(join(prefix, 'claude'), '#!' + process.execPath + '\n' + body, {mode:0o700});
    writeFileSync(join(harness, 'claude'), '#!/bin/sh\nexit 90\n', {mode:0o700});
  }
  const script = 'const {installPluginToHosts} = await import(process.argv[1]); console.log(JSON.stringify(installPluginToHosts(process.cwd(), ["claude"])))';
  const url = new URL('../../src/hostgen/sync.ts', import.meta.url).href;
  const run = (path: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',script,url], {
    cwd:harness, encoding:'utf8', env:{...process.env, PATH:path},
  }));
  const staged = run([harness, '.'].join(delimiter));
  assert.equal(staged.steps[0].results.length, 0);
  assert.match(staged.steps[0].skipped, /CLI not found/);
  const installed = run([harness, '.', prefix].join(delimiter));
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const received = installed.steps[0].results.map((step: {output:string}) => JSON.parse(step.output));
  assert.deepEqual(received, [
    ['plugin','marketplace','add',join(harness,'.forge','dist','claude-code')],
    ['plugin','install','forge-harness@forge-harness-local'],
  ]);
});

test('an external npm .bin resolves both host packages and rejects a project-local shim', {skip:process.platform !== 'win32'}, t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge external tools-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const modules = join(base, 'node_modules');
  const shims = join(modules, '.bin');
  mkdirSync(shims, {recursive:true});
  const url = new URL('../../src/hostgen/host-cli.ts', import.meta.url).href;
  for (const [name, pkg, file] of [['codex', '@openai/codex', 'codex.js'], ['claude', '@anthropic-ai/claude-code', 'claude.exe']] as const) {
    const dir = join(modules, pkg);
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name:pkg, bin:{[name]:file}}));
    writeFileSync(join(dir,file), '');
    writeFileSync(join(shims,name+'.cmd'), '@exit /b 99\r\n');
    const script = 'const {resolveHostCli:r}=await import(process.argv[1]); console.log(JSON.stringify([r(process.argv[2],[]),r(process.argv[2],[process.argv[3]])]))';
    const found = JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',script,url,name,base], {
      encoding:'utf8', env:{...process.env, PATH:shims},
    }));
    assert.deepEqual(found, [name==='codex' ? [process.execPath,join(dir,file)] : [join(dir,file)], null]);
  }
});

test('Codex uses the matching Windows binary and refuses a project-owned or mismatched package', {skip:process.platform !== 'win32'}, t => {
  const tools = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-codex-')));
  t.after(() => rmSync(tools, {recursive:true, force:true}));
  const scope = join(tools,'node_modules/@openai');
  const cli = join(scope,'codex');
  const native = join(scope,'codex-win32-' + process.arch);
  const bin = join(native,'vendor', (process.arch === 'x64' ? 'x86_64' : 'aarch64') + '-pc-windows-msvc','bin');
  mkdirSync(bin,{recursive:true});
  mkdirSync(cli);
  writeFileSync(join(tools,'codex.cmd'),'@exit /b 99\r\n');
  writeFileSync(join(cli,'package.json'),JSON.stringify({name:'@openai/codex',version:'1.0.0',bin:'codex.js'}));
  writeFileSync(join(cli,'codex.js'),'');
  writeFileSync(join(bin,'codex.exe'),'');
  const url = new URL('../../src/hostgen/host-cli.ts', import.meta.url).href;
  const script = 'const {resolveHostCli:r}=await import(process.argv[1]);console.log(JSON.stringify(r("codex",process.argv.slice(2)) ?? null))';
  const resolveCodex = (...roots:string[]) => JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script,url,...roots],
    {encoding:'utf8',env:{...process.env,PATH:tools}}));
  const metadata = (version:string) => writeFileSync(join(native,'package.json'),JSON.stringify({name:'@openai/codex',version:version+'-win32-'+process.arch}));
  metadata('1.0.0');
  assert.deepEqual(resolveCodex(),[join(bin,'codex.exe')]);
  assert.equal(resolveCodex(native),null);
  metadata('2.0.0');
  assert.equal(resolveCodex(),null);
});
