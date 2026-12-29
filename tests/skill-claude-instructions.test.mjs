import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const roots = ['skills/forge', '.agents/skills/forge', '.claude/skills/forge',
  '.cursor/skills/forge', '.github/skills/forge']
const orderedFiles = ['`CLAUDE.md`', '`.claude/CLAUDE.md`', '`CLAUDE.local.md`']

function section(body, heading) {
  const match = new RegExp('^' + heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n', 'm').exec(body)
  assert(match, heading + ' missing')
  const rest = body.slice(match.index + match[0].length)
  const next = rest.search(/^#{1,2} /m)
  return (next === -1 ? rest : rest.slice(0, next)).replace(/<!--[\s\S]*?-->/g, '')
}

function assertOrderedClaudeFiles(text, label) {
  let cursor = -1
  for (const token of orderedFiles) {
    const pos = text.indexOf(token)
    assert.notEqual(pos, -1, label + ' missing ' + token)
    assert(pos > cursor, label + ' must list ' + token + ' after previous Claude instruction file')
    cursor = pos
  }
}

test('forge SKILL.md names the same ordered Claude instruction files as instructions.md', () => {
  const instructions = section(read('skills/forge/references/instructions.md'), '## Read')
  assertOrderedClaudeFiles(instructions, 'skills/forge/references/instructions.md')
  for (const root of roots) {
    const scope = section(read(root + '/SKILL.md'), '## Establish scope')
    assertOrderedClaudeFiles(scope, root + '/SKILL.md')
  }
})

test('dropping, commenting out, or reordering a Claude instruction file fails the lockstep check', () => {
  const scope = section(read('skills/forge/SKILL.md'), '## Establish scope')
  for (const token of orderedFiles) {
    assert.throws(() => assertOrderedClaudeFiles(scope.replaceAll(token, ''), 'dropped'), {code: 'ERR_ASSERTION'})
  }
  const reversed = scope
    .replace('`.claude/CLAUDE.md`', '__LOCAL__')
    .replace('`CLAUDE.local.md`', '`.claude/CLAUDE.md`')
    .replace('__LOCAL__', '`CLAUDE.local.md`')
  assert.throws(() => assertOrderedClaudeFiles(reversed, 'reversed'), {code: 'ERR_ASSERTION'})
})
