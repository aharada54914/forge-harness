import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { installPluginToHosts } from '../../src/hostgen/sync.ts';

const id = 'forge-harness@forge-harness-local';

for (const host of ['codex', 'claude-code']) test(host + ' verifies the live user plugin without project setup', t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-global-')));
  t.after(() => rmSync(temp, {recursive:true, force:true}));
  const harness = join(temp, 'forge'), cwd = join(temp, 'project'), bin = join(temp, 'bin');
  mkdirSync(cwd);
  mkdirSync(bin);
  const source = resolve(import.meta.dirname, '../..');
  for (const item of ['forge-manifest.json', 'skills', 'agents', 'bin', 'src', 'schemas', 'package.json'])
    cpSync(join(source, item), join(harness, item), {recursive:true});
  const install = installPluginToHosts(harness, [host], false, true);
  assert.ok(install.ok, JSON.stringify(install.errors));
  const stage = install.steps[0].stagedDir;
  const codex = host === 'codex';
  if (codex) assert.equal(existsSync(join(stage, 'plugin.json')), false);
  const cli = codex ? 'codex' : 'claude';
  const version = JSON.parse(readFileSync(join(harness,'forge-manifest.json'),'utf8')).version;
  const cache = join(temp, '.' + cli, 'plugins/cache/forge-harness-local/forge-harness', version);
  cpSync(stage, cache, {recursive:true});
  const reply = join(temp, 'reply.json');
  const body = `const reply = require(${JSON.stringify(reply)});
if (process.argv.includes('plugin')) console.log(JSON.stringify(reply));
else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method} = JSON.parse(line);
  if (id) console.log(JSON.stringify({id,result:method==='hooks/list' ? {data:[{cwd:process.cwd(),errors:[],hooks:reply}]} : {config:{}}}));
});`;
  if (process.platform === 'win32') {
    const name = codex ? '@openai/codex' : '@anthropic-ai/claude-code';
    const pkg = join(bin,'node_modules',name);
    mkdirSync(pkg,{recursive:true});
    writeFileSync(join(pkg,'package.json'),JSON.stringify({name,bin:{[cli]:'cli.cjs'}}));
    writeFileSync(join(pkg,'cli.cjs'),body);
    writeFileSync(join(bin,cli+'.cmd'),'@exit /b 90\r\n');
  } else writeFileSync(join(bin, cli), '#!' + process.execPath + '\n' + body, {mode:0o700});

  const env = {HOME:temp, USERPROFILE:temp, SystemRoot:process.env.SystemRoot, TEMP:temp, TMPDIR:temp,
    PATH:bin + delimiter + process.env.PATH, [codex ? 'CODEX_SANDBOX' : 'CLAUDECODE']:'1'};
  const run = (...args: string[]) => {
    const res = spawnSync(process.execPath,[join(harness,'bin/forge.mjs'),...args,'--json'],{env,cwd,encoding:'utf8'});
    assert.ok(res.stdout, res.stderr);
    return JSON.parse(res.stdout);
  };
  const preflight = () => run('doctor','--isolation-preflight');
  const sourcePath = join(cache,'.codex/hooks.json');
  const hooks = codex ? JSON.parse(readFileSync(sourcePath,'utf8')).hooks : {};
  const rows = codex ? ['PreToolUse','PostToolUse','Stop'].map((event,i) => {
    const entry = hooks[event][0];
    return {key:id+':.codex/hooks.json:'+['pre_tool_use','post_tool_use','stop'][i]+':0:0',source:'plugin',
      pluginId:id,sourcePath,matcher:entry.matcher ?? null,async:false,enabled:true,trustStatus:'trusted',
      command:process.platform === 'win32' ? entry.hooks[0].commandWindows : entry.hooks[0].command};
  }) : [{id,scope:'user',version,installPath:cache,readFromFolder:stage,enabled:true}];
  writeFileSync(reply,JSON.stringify(rows));
  const ready = preflight();
  assert.equal(ready.ok,true, JSON.stringify(ready));
  assert.equal(run('verify').checks.find((c:{name:string}) => c.name === 'manifest').exitCode,0);
  for (const dir of ['.codex','.claude','.forge/hooks']) assert.equal(existsSync(join(cwd,dir)),false);
  writeFileSync(reply,JSON.stringify(rows.map((row,i) => i ? row : {...row,enabled:false})));
  assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
  writeFileSync(reply,JSON.stringify(rows.map(row => ({...row,trustStatus:'untrusted', scope:'project'}))));
  assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
  writeFileSync(reply,JSON.stringify(rows));
  if (codex) {
    writeFileSync(reply,JSON.stringify(rows.slice(0,2)));
    assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
    writeFileSync(reply,JSON.stringify(rows));
  }
  const file = join(cwd,codex ? '.codex/hooks.json' : '.claude/settings.local.json');
  mkdirSync(dirname(file));
  writeFileSync(file,'{"disableAllHooks":true}');
  assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
  rmSync(file);
  const local = join(cwd,'.forge/hooks');
  mkdirSync(local,{recursive:true});
  writeFileSync(join(local,'trust.json'),'{}');
  assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
  rmSync(join(local,'trust.json'));
  const entry = join(stage,'entry.mjs');
  writeFileSync(entry, readFileSync(entry, 'utf8') + '\n');
  assert.equal(preflight().code,'HOOK_BYPASS_DETECTED');
});
