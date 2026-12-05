import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const harness = join(import.meta.dirname,'../..');
const entry = join(harness,'bin/forge.mjs');

test('every canonical CLI command is reachable and offers a JSON response', () => {
  const spec = readFileSync(join(harness,'docs/spec/specs/01-core-kernel.md'),'utf8').split('## 2. ')[1].split('### 2.1')[0];
  const names = new Set(spec.split('\n').filter(line => line.startsWith('| `forge '))
    .flatMap(line => [...line.split(' | ')[0].matchAll(/`forge ([a-z-]+)/g)].map(match => match[1])));
  assert.ok(names.size >= 28);
  const root = mkdtempSync(join(tmpdir(),'forge-cli-surface-'));
  try {
    for (const name of names) {
      const run = spawnSync(process.execPath,[entry,name,'--invalid-surface-probe','--json'],{cwd:root,encoding:'utf8',timeout:10000});
      assert.equal(run.error,undefined,name);
      const output = JSON.parse(run.stdout);
      assert.doesNotMatch(JSON.stringify(output), /unknown command[: ]/i,name);
      assert.ok([0,1,2].includes(run.status ?? -1),name);
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('canonical change lifecycle commands operate on a real disposable Git project', () => {
  const root = mkdtempSync(join(tmpdir(),'forge-cli-project-'));
  const run = (exe:string,args:string[],expected:number) => {
    const child = spawnSync(exe,args,{cwd:root,encoding:'utf8',input:'',timeout:20000});
    assert.equal(child.status,expected,args.join(' ')+'\n'+child.stdout+'\n'+child.stderr);
    return child.stdout;
  };
  const git = (...args:string[]) => run('git',args,0);
  const forge = (args:string[],expected=0) => JSON.parse(run(process.execPath,[entry,...args,'--json'],expected));
  try {
    git('init','-qb','main');
    git('config','user.name','Trial');
    git('config','user.email','trial@localhost');
    writeFileSync(join(root,'.gitignore'),'/changes/\n/.forge/\n');
    git('add','-A');
    git('commit','-qm','Baseline');
    const plan = forge(['plan','Design the trial']);
    assert.equal(plan.state,'SCOPING');
    assert.equal(plan.changeId,'CHG-001');
    assert.equal(forge(['change','--kind','bugfix','Repair the trial']).changeId,'CHG-002');
    const hotfix = forge(['hotfix','start','INC-123']);
    assert.equal(hotfix.state,'HOTFIX_EXPEDITED');
    assert.equal(hotfix.run.risk_tier,'tier-2');
    writeFileSync(join(root,'app.ts'),'export const total = 0;\n');
    assert.deepEqual(forge(['impact','--change','CHG-002']).touched_paths,['app.ts']);
    const proposal = forge(['reconcile','CHG-002','--prepare']);
    assert.equal(proposal.status,'PREPARED');
    assert.ok(existsSync(proposal.path));
    const tree = forge(['worktree','create','CHG-002']);
    assert.ok(existsSync(join(tree.path,'.git')));
    assert.equal(forge(['worktree','clean','CHG-002']).operation,'clean');
    assert.equal(forge(['retro','--change','CHG-002']).status,'PASS');
    assert.equal(forge(['drift','--layer','spec','--change','CHG-002']).status,'CLEAN');
    assert.equal(forge(['ship','--change','CHG-002'],2).code,'SHIP_NOT_READY');
  } finally { rmSync(root,{recursive:true,force:true}); }
});
