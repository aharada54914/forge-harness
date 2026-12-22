import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { installPluginToHosts, syncHostAdapters } from '../../src/hostgen/sync.ts';
import { harness, put, tempRepo } from './fixtures.ts';

const refs = 'skills/forge-workflow/references';
function fixture(t: TestContext) {
  const source = tempRepo(t), target = tempRepo(t);
  for (const path of ['forge-manifest.json','schemas','skills','agents','bin/forge-hook.mjs'])
    cpSync(join(harness,path), join(source,path), { recursive:true });
  rmSync(join(source,refs), {recursive:true,force:true});
  return {source,target};
}

test('references ship to both shared roots and all plugin bundles', t => {
  const {source,target} = fixture(t);
  const path = refs + '/guide.md';
  const watched = new Set<string>();
  const sync = (checkOnly = false) => syncHostAdapters(target,source,{checkOnly,watchInput:p => watched.add(p)});
  const body = 'line\n'.repeat(200);
  const file = put(source,path,body);
  put(source,refs+'/ignore.txt','ignored');
  const initial = sync();
  assert.ok(initial.ok, initial.errors?.join('\n'));
  assert.ok(watched.has(file) && watched.has(join(source,refs)));
  const stage = () => installPluginToHosts(source,[],false,true);
  const plugins = stage();
  assert.ok(plugins.ok, plugins.errors.join('\n'));
  assert.equal(plugins.steps.length, 4);
  const roots = [join(target,'.agents'), join(target,'.claude'), ...plugins.steps.map(s => s.stagedDir)];
  for (const root of roots) {
    assert.equal(readFileSync(join(root,path),'utf8'), body);
    assert.ok(!existsSync(join(root,refs,'ignore.txt')));
  }
  put(source,path,'updated');
  assert.equal(sync(true).driftedFiles.filter(p => p.endsWith(path)).length, 2);
  assert.ok(sync().ok);
  rmSync(file);
  assert.equal(sync(true).driftedFiles.filter(p => p.includes(path+' (stale)')).length, 2);
  assert.ok(sync().ok && stage().ok);
  for (const root of roots) assert.ok(!existsSync(join(root,path)));
});
test('skill reference limits and unsafe entries fail before staging', t => {
  const {source,target} = fixture(t);
  const dir = join(source,refs);
  for (const [kind,code] of [['long','SKILL_TOO_LONG'],['tool','HOST_TOOL_NAME_LEAK'],['directory','nested'],['link','symlink'],['link-root','symlink']]) {
    rmSync(dir,{recursive:true,force:true});
    if (kind === 'link-root') symlinkSync(target,dir,'junction');
    else {
      mkdirSync(dir);
      if (kind === 'directory') mkdirSync(join(dir,'nested'));
      if (kind === 'link') symlinkSync(target,join(dir,'link.md'),'junction');
      if (kind === 'long' || kind === 'tool') put(source,refs+'/bad.md',kind === 'long' ? 'x\n'.repeat(201) : 'Bash');
    }
    const sync = syncHostAdapters(target,source);
    assert.match(sync.errors?.join(' ') ?? '', new RegExp(code,'i'));
    assert.deepEqual(sync.writtenFiles, []);
    assert.equal(installPluginToHosts(source,[],false,true).ok,false);
  }
});
