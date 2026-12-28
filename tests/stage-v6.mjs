// CI only. Exercise the retained tests against the exact v6 implementation used by Playbooks.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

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

// Reintroduce each retired entry in a private copy. Never register a host hook.
const root = mkdtempSync(join(tmpdir(),'forge-retirement-'))
const run = ()=>spawnSync(process.execPath, ['--test','--test-reporter=tap',
  '--test-name-pattern=^host manifests have only skill registration$','tests/distribution.test.mjs'],
  {cwd:root,encoding:'utf8'})
try {
  for (const path of ['.antigravity-plugin','.codex-plugin','.claude-plugin','plugin.json','tests/distribution.test.mjs'])
    cpSync(path,join(root,path),{recursive:true})
  const clean = run()
  assert.equal(clean.status,0,clean.stdout)
  assert.match(clean.stdout,/^# pass 1$/m)
  for (const file of ['.agents/hooks.json','.claude/settings.json','.codex/hooks.json',
    '.github/hooks/forge-hooks.json','.forge/hooks/entry.mjs','.forge/hooks/plugin-entry.mjs',
    '.forge/hooks/trust.json','package.json']) {
    const expected = file.replace(/^(\.forge|\.github)\/hooks\/.+$/, '$1/hooks')
    cpSync('.v6/'+file,join(root,file))
    const result = run()
    assert.equal(result.status,1,result.stderr)
    assert.match(result.stdout,/not ok \d+ - host manifests have only skill registration/)
    assert.match(result.stdout,/ERR_ASSERTION/)
    assert(result.stdout.includes(expected),file)
    rmSync(join(root,expected),{recursive:true})
    console.log('Rejected legacy registration:',file)
  }
} finally {
  rmSync(root,{recursive:true,force:true})
}
