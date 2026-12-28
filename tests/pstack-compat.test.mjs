import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, readdirSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const manifests = ['plugin.json', '.cursor-plugin/plugin.json', '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json', '.antigravity-plugin/plugin.json']

test('plugin manifests share name and version, including the Cursor manifest', () => {
  const parsed = manifests.map(path => {
    assert(existsSync(path), path)
    return JSON.parse(read(path))
  })
  for (const manifest of parsed) {
    assert.equal(manifest.name, 'forge-harness')
    assert.equal(manifest.version, '7.0.0')
  }
  const cursor = parsed[1]
  assert.equal(cursor.skills, './skills/')
})

test('forge skill reads project instructions and host skill paths', () => {
  const skill = read('skills/forge/SKILL.md')
  for (const path of ['AGENTS.md', 'CLAUDE.md', '.cursor/rules', '.cursor/skills/',
    '.claude/skills/', '.agents/skills/', '.github/skills/', 'verify-*'])
    assert(skill.includes(path), path)
  const hosts = read('skills/forge/references/hosts.md')
  for (const path of ['.cursor/skills/', '.claude/skills/', '.agents/skills/',
    '.github/skills/', '.cursor-plugin/plugin.json', 'AGENTS.md', 'CLAUDE.md'])
    assert(hosts.includes(path), path)
})

test('verification and formal-verification notes name pstack sections and discovery', () => {
  const empirical = read('skills/forge/references/verification-skill.md')
  for (const section of ['Launch', 'Doctor', 'Drive', 'Evidence', 'Cleanup', 'Helpers', 'features/'])
    assert(empirical.includes(section), section)
  const formal = read('skills/forge/references/formal-verification.md')
  assert(formal.includes('model checker'))
  assert(formal.includes('sync commit'))
  const instructions = read('skills/forge/references/instructions.md')
  assert(instructions.includes('Never bulk-overwrite an existing `AGENTS.md`'))
  assert(instructions.includes('plugin cache'))
  const hosts = read('skills/forge/references/hosts.md')
  assert(hosts.includes('<handle>-mode'))
})

test('this repository still has no implicit instruction files of its own', () => {
  for (const path of ['CLAUDE.md', '.cursorrules', '.cursor/rules'])
    assert.equal(existsSync(path), false, path)
  assert.deepEqual(readdirSync('skills'), ['forge'])
})
