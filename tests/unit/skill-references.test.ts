import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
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

test('an agent whose role was renamed is removed even when no sync state records it', t => {
  const {source,target} = fixture(t);
  assert.ok(syncHostAdapters(target,source).ok);
  const stage = () => installPluginToHosts(source,[],false,true);
  const staged = stage().steps.map(s => s.stagedDir);
  const dirs = [...['.claude','.codex','.github','.agents'].map(d => join(target,d,'agents')),
    join(staged[0],'agents'), join(staged[1],'.codex/agents'), join(staged[2],'.github/agents'), join(staged[3],'agents')];
  const old = dirs.map(dir => {
    const name = readdirSync(dir).find(f => f.startsWith('comment-auditor'))!;
    const body = readFileSync(join(dir,name),'utf8');
    put(dir,'adapted-'+name,body);
    return put(dir,name.replace('comment-auditor','old-role'),body.replaceAll('comment-auditor','old-role'));
  });
  const check = syncHostAdapters(target,source,{checkOnly:true});
  assert.equal(check.driftedFiles.filter(p => /old-role.*\(stale\)/.test(p)).length, 4);
  assert.match(syncHostAdapters(target,source).errors?.join(' ') ?? '', /old-role\.md: UNMANAGED_FILE_CONFLICT/);
  assert.ok(existsSync(old[0]));
  assert.ok(syncHostAdapters(target,source,{force:true}).ok && stage().ok);
  for (const file of old) assert.ok(!existsSync(file), file);
  for (const dir of dirs) assert.ok(readdirSync(dir).some(f => f.startsWith('adapted-')), dir);
});
