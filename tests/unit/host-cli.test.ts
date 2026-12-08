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
