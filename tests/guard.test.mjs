import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {checkDiff} from '../.github/workflows/scripts/guard.mjs'

test('base guard catches rewritten evidence and weakened checks in git objects', t=>{
  const root = mkdtempSync(join(tmpdir(),'forge guard '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  git('init','-q')
  const paths = ['changes/record','tests/a.test.mjs','.github/workflows/ci.yml','README.md']
  function snapshot(value) {
    for (const path of paths) {
      mkdirSync(join(root,path,'..'),{recursive:true})
      writeFileSync(join(root,path),value)
    }
    git('add','.')
    return git('write-tree')
  }
  const base = snapshot('original')
  const head = snapshot('replacement')
  const result = checkDiff({root,base,head,approvals:[],now:Date.now()})
  assert.deepEqual(result.findings.map(f=>f.path).sort(),paths.slice(0,3).sort())
  assert.deepEqual(checkDiff({root,base,head:base,approvals:[],now:Date.now()}).findings,[])
})
