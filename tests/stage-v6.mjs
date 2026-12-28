// CI only. Exercise the retained tests against the exact v6 implementation used by Playbooks.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'

const revision = '5a94f7de4f27fbf7c6b6991d0697a34a3909eca2'
const git = (...args)=>execFileSync('git',args)
git('clone','--quiet','--no-checkout','.','.v6')
git('-C','.v6','-c','core.autocrlf=false','checkout','--quiet','--detach',revision)
const files = git('ls-tree','-rz','--name-only',revision,'--','tests','.mutations',
  ...['check-generated.mjs','check-waivers.mjs','check-generated.test.mjs',
      'windows-path.test.mjs','windows-review-spec.test.mjs'].map(f=>'.github/workflows/scripts/'+f))
  .toString().split('\0').filter(Boolean)
assert.equal(files.length,81)
for (const file of files) {
  const bytes = git('show','HEAD:'+file)
  assert(bytes.equals(readFileSync('.v6/'+file)), 'v6 compatibility input changed: '+file)
  writeFileSync('.v6/'+file,bytes)
}
console.log(files.length, 'v6 checks and fixtures verified at',revision)
