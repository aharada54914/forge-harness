import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {join, posix} from 'node:path'
import {tmpdir} from 'node:os'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const routes = {
  python:'pytest', typescript:'tsc', web:'Playwright', go:'go test', rust:'cargo test',
  jvm:'mvn', dotnet:'dotnet test', cpp:'ctest', ruby:'rspec', php:'phpunit', swift:'swift test',
  scripts:'Pester', sql:'sqlfluff', terraform:'tofu test', azure:'bicep build',
  aws:'cdk synth', kubernetes:'helm template', ci:'actionlint'
}
function bundle(dir) {
  const files = new Map()
  for (const name of readdirSync(dir,{recursive:true})) {
    const file = join(dir,name)
    assert(!lstatSync(file).isSymbolicLink(), file)
    if (lstatSync(file).isDirectory()) continue
    assert(name.endsWith('.md'), name)
    files.set(name.replaceAll('\\','/'),read(file))
  }
  return files
}
function validate(files) {
  const entry = files.get('SKILL.md')
  assert.match(entry,/^---\nname: forge\ndescription: "[^"\n]*\/forge[^"\n]*"\n---\n/)
  const seen = new Set()
  function visit(name) {
    if (seen.has(name)) return
    seen.add(name)
    const body = files.get(name)
    assert(body?.trim(), name)
    assert(!/overdrive|autonomy_grant|forge-hook|forge overdrive|^name: /im.test(name === 'SKILL.md' ? body.replace(/^---\n[\s\S]*?\n---\n/, '') : body), name)
    for (const [,link] of body.matchAll(/\]\((?!https?:\/\/)([^)#\s]+\.md)(?:#[^)]*)?\)/gi))
      visit(posix.join(posix.dirname(name),link))
  }
  visit('SKILL.md')
  assert.equal(seen.size, files.size, 'unreachable notes')
  for (const [key,tool] of Object.entries(routes)) {
    const path = 'references/'+key+'.md'
    assert(entry.includes(']('+path+')'),path)
    const note = files.get(path)
    assert(note.includes(tool),tool)
    for (const section of ['Detect','Static checks','Exercise','Failure example','Boundary'])
      assert.match(note,new RegExp('## '+section+'\\n[^#\\n].{20}'),key+' '+section)
  }
}

test('install one portable skill into clean host locations', t => {
  const root = mkdtempSync(join(tmpdir(),'forge install '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  assert.deepEqual(readdirSync('skills'),['forge'])
  assert.deepEqual(readdirSync('.agents/skills').sort(),['forge','forge-playbooks','verify-forge','verify-forge-model'])
  const source = bundle('skills/forge')
  for (const host of ['.agents','.github','.claude','.cursor'])
    assert.deepEqual(bundle(host+'/skills/forge'),source)
  for (const host of ['.agents','.github','.claude','.cursor']) {
    const dir = join(root,host,'skills','forge')
    cpSync('skills/forge',dir,{recursive:true})
    validate(bundle(dir))
  }
})
test('host manifests have only skill registration',()=>{
  for (const prefix of ['', '.claude-plugin/', '.codex-plugin/', '.antigravity-plugin/']) {
    const manifest = JSON.parse(read(prefix+'plugin.json'))
    assert.equal(manifest.version,'7.0.0')
    assert.equal(manifest.name,'forge-harness')
    assert.equal(manifest.skills ?? (prefix === '.claude-plugin/' && './skills/'),
      prefix ? './skills/' : 'skills/')
    for (const key of Object.keys(manifest))
      assert(['$schema','version','name','description','license','skills'].includes(key),key)
  }
  for (const path of ['bin','hooks','agents','commands','prompts','CLAUDE.md','.cursorrules','src','native','package.json','forge-manifest.json',
    '.forge/hooks','.claude/settings.json','.codex/hooks.json','.agents/hooks.json','.github/hooks',
    '.claude/commands','.github/prompts','.codex/agents','.github/agents','.agents/agents'])
    assert(!existsSync(path),path)
})
test('reject missing routes, lost failure guidance and extra registration',()=>{
  for (const key of Object.keys(routes)) {
    const files = bundle('skills/forge')
    const path = 'references/'+key+'.md'
    files.set(path,files.get(path).replace('## Failure example',''))
    assert.throws(()=>validate(files),{code:'ERR_ASSERTION'})
    files.delete(path)
    assert.throws(()=>validate(files),{code:'ERR_ASSERTION'})
  }
  const files = bundle('skills/forge')
  files.set('other/SKILL.md',files.get('SKILL.md'))
  assert.throws(()=>validate(files),/unreachable/)
})

function checkEntry(path) {
  assert(!/(?:^|\/)(?:commands|hooks|agents|prompts|instructions|rules)\/|^(?:\.agent|\.agents)\/workflows\/|(?:^|\/)(?:hooks\.json|settings(?:\.local)?\.json|copilot-instructions\.md|CLAUDE\.md|\.cursorrules)$|^\.codex\/config\.toml$/i.test(path),path)
}

test('reject implicit instructions, secondary commands and missing linked notes',()=>{
  for (const path of ['commands/forge-extra.md','.github/copilot-instructions.md',
    '.github/instructions/extra.instructions.md','CLAUDE.md','.claude/CLAUDE.md',
    '.cursor/rules/extra.mdc','.agent/workflows/extra.md','.agent/rules/extra.md',
    '.codex/config.toml','.claude/settings.local.json'])
    assert.throws(()=>checkEntry(path),{code:'ERR_ASSERTION'})
  const files = bundle('skills/forge')
  files.set('SKILL.md',files.get('SKILL.md')+'\n[broken](missing.md#section)\n')
  assert.throws(()=>validate(files),/missing\.md/)
})

test('one repository entry, with no implicit launchers or secondary commands',()=>{
  const allowed = new Set(['.agents/skills/forge/SKILL.md','skills/forge/SKILL.md',
    '.claude/skills/forge/SKILL.md','.cursor/skills/forge/SKILL.md','.github/skills/forge/SKILL.md',
    '.agents/skills/verify-forge/SKILL.md','.claude/skills/verify-forge/SKILL.md',
    '.cursor/skills/verify-forge/SKILL.md','.github/skills/verify-forge/SKILL.md',
    '.agents/skills/verify-forge-model/SKILL.md','.claude/skills/verify-forge-model/SKILL.md',
    '.cursor/skills/verify-forge-model/SKILL.md','.github/skills/verify-forge-model/SKILL.md',
    '.agents/skills/forge-playbooks/SKILL.md','.claude/skills/forge-playbooks/SKILL.md',
    '.cursor/skills/forge-playbooks/SKILL.md','.github/skills/forge-playbooks/SKILL.md'])
  for (const dir of ['.agents','.github','.claude','.codex','.agent','.cursor','skills','commands','.forge']) {
    if (!existsSync(dir)) continue
    for (const rel of readdirSync(dir,{recursive:true})) {
      const path = dir+'/'+rel.replaceAll('\\','/')
      if (lstatSync(path).isDirectory()) continue
      if (/\/skill\.md$/i.test(path)) assert(allowed.delete(path),path)
      checkEntry(path)
    }
  }
  assert.equal(allowed.size,0)
  for (const file of ['AGENTS.md',...bundle('skills/forge').keys()].map(name=>
    name === 'AGENTS.md' ? name : 'skills/forge/'+name)) {
    assert.doesNotMatch(read(file),/\b(?:autonomy_grant|overdrive|sandbox-exec|bwrap)\b|\bforge (?:init|doctor|plan|verify|change|manifest|cloud|gate)\b|\/forge-[a-z]/i,file)
  }
})

test('scan the entire skill after frontmatter, including horizontal rules',()=>{
  for (const forbidden of ['forge-hook','name: secondary']) {
    const files = bundle('skills/forge')
    files.set('SKILL.md',files.get('SKILL.md')+'\n---\n'+forbidden+'\n')
    assert.throws(()=>validate(files),/SKILL\.md/)
  }
})
