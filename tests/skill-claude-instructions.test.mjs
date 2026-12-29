import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const roots = ['skills/forge', '.agents/skills/forge', '.claude/skills/forge',
  '.cursor/skills/forge', '.github/skills/forge']
const files = ['.claude/CLAUDE.md', 'CLAUDE.local.md']

test('forge SKILL.md names the same Claude instruction files as instructions.md', () => {
  const instructions = read('skills/forge/references/instructions.md')
  for (const file of files)
    assert(instructions.includes(file), 'instructions.md ' + file)
  for (const root of roots) {
    const skill = read(root + '/SKILL.md')
    for (const file of files)
      assert(skill.includes(file), root + '/SKILL.md ' + file)
  }
})

test('dropping a Claude instruction file from SKILL.md fails the lockstep check', () => {
  const skill = read('skills/forge/SKILL.md')
  for (const file of files) {
    const stripped = skill.replaceAll(file, 'CLAUDE.md')
    assert.throws(() => {
      for (const name of files)
        assert(stripped.includes(name), name)
    }, {code: 'ERR_ASSERTION'})
  }
})
