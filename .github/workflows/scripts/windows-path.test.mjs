import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HOSTS, ALLOW_CASES, WARNING_CASES, encodePolicyCase, parseHostDecision } from '../../../tests/adversarial/cases.ts';

test('600-character installation and project preserve hook decisions and reject a redirected junction', t => {
  assert.equal(process.platform, 'win32');
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-long-')));
  t.after(() => rmSync(base, {recursive:true, force:true, maxRetries:5}));
  const source = resolve(import.meta.dirname, '../../..');
  const env = {...process.env, LOCALAPPDATA:join(base, 'local')};
  mkdirSync(env.LOCALAPPDATA);
  function deep(name) {
    let dir = join(base, name);
    while (dir.length < 510) dir = join(dir, 'd'.repeat(64));
    dir = join(dir, 'f'.repeat(599 - dir.length));
    mkdirSync(dir, {recursive:true});
    assert.equal(realpathSync.native(dir).length, 600);
    return dir;
  }
  const install = deep('日本語 harness'), project = deep("user's project");
  for (const name of ['bin','src','skills','agents','schemas','forge-manifest.json','package.json']) {
    cpSync(join(source,name), join(install,name), {recursive:true});
  }
  const cli = join(install, 'bin/forge.mjs');
  const node = (cwd, ...args) => execFileSync(process.execPath, args, {env,cwd,encoding:'utf8',timeout:45000}).trim();
  const shorten = dir => node(base,cli,'windows-path',dir);
  const home = shorten(install), cwd = shorten(project);
  cpSync(join(source,'node_modules'), join(install,'node_modules'), {recursive:true});
  assert.equal(shorten(cwd), cwd);
  assert.equal(realpathSync.native(home),install);
  assert.equal(realpathSync.native(cwd),project);
  for (const host of ['claude','codex']) {
    const stage = JSON.parse(node(home,cli,'plugin','install','--only',host,'--stage-only','--json'));
    assert.equal(stage.ok, true);
    assert.ok(realpathSync.native(stage.steps[0].stagedDir).startsWith(install + '\\'));
  }
  const baseline = join(base,'baseline');
  mkdirSync(baseline);
  const git = (...args) => execFileSync('git',args,{cwd:baseline,env});
  git('init','-q','-b','main');
  writeFileSync(join(baseline,'tracked.txt'),'before');
  writeFileSync(join(baseline,'deleted.txt'),'gone');
  git('add','.');
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','commit','-qm','base');
  cpSync(join(baseline,'.git'), join(project,'.git'), {recursive:true});
  writeFileSync(join(project,'tracked.txt'),'after');
  writeFileSync(join(project,'new.txt'),'new');
  assert.equal(JSON.parse(node(cwd,cli,'init',cwd,'--json')).status,'PASS');
  for (const host of HOSTS) for (const sample of [ALLOW_CASES[0], WARNING_CASES[0]]) {
    const r = spawnSync(process.execPath, ['.forge/hooks/entry.mjs','--host',host,'--cwd','.'],
      {cwd,env,encoding:'utf8',input:encodePolicyCase(host,sample),timeout:30000});
    assert.ifError(r.error);
    const allowed = sample.code === 'ALLOW';
    assert.equal(parseHostDecision(host,r.status,r.stdout), 'allow', host + ' ' + r.stderr);
    assert.equal(r.stderr, allowed ? '' : 'forge warning: ' + sample.code + '\n');
  }
  const plan = JSON.parse(node(cwd,cli,'plan','Verify long paths','--check','node --test','--json'));
  for (const name of ['tracked.txt','deleted.txt','new.txt']) assert.ok(plan.impact.touched_paths.includes(name), name);
  if (env.FORGE_TEST_REQUIRE_WINDOWS_SANDBOX === '1') {
    // No Codex profile in the fixture. The other three host registrations remain active.
    rmSync(join(project,'.codex'), {recursive:true});
    const review = spawnSync(process.execPath,[cli,'overdrive','Check review boundary','--risk-tier','tier-2',
      '--check','node --test','--json'],{cwd,env,encoding:'utf8',timeout:90000});
    assert.ifError(review.error);
    assert.equal(review.status,2,review.stderr + review.stdout);
    assert.equal(JSON.parse(review.stdout).code,'GATE_EVIDENCE_REQUIRED',review.stdout);
  }
  unlinkSync(cwd);
  symlinkSync(install,cwd,'junction');
  const blocked = spawnSync(process.execPath,[cli,'windows-path',project,'--json'],{cwd:base,env,encoding:'utf8',timeout:30000});
  assert.equal(blocked.status,2);
  assert.equal(JSON.parse(blocked.stdout).code,'WINDOWS_PATH_UNAVAILABLE');
  assert.equal(realpathSync.native(cwd),install);
});
