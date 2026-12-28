import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const notes = ['dotnet.md', 'php.md', 'ruby.md', 'swift.md', 'cpp.md', 'sql.md', 'scripts.md']
const roots = [
  'skills/forge',
  '.agents/skills/forge',
  '.claude/skills/forge',
  '.cursor/skills/forge',
  '.github/skills/forge'
]
const verificationLink = /\]\((?:\.\.?\/)*verification\.md(?:#[^)\s]*)?\)/

function codeSpans(body) {
  return [...body.matchAll(/`([^`\n]+)`/g)].map(([, code]) => code.trim()).filter(Boolean)
}

function hasExecutableOrInventory(body) {
  if (/```[^\n]*\n[\s\S]+?```/.test(body)) return true
  const codes = codeSpans(body)
  if (codes.some(code =>
    /\S\s+\S/.test(code) ||
    /[./-]/.test(code) ||
    /^[A-Za-z][A-Za-z0-9_+-]*$/.test(code)
  )) return true
  return [...body.matchAll(/^[-*] .+$/gm)].length >= 2
}

function assertNote(body, label) {
  assert.match(body, verificationLink, label + ' verification.md')
  assert.equal(hasExecutableOrInventory(body), true, label + ' command or inventory')
}

test('remaining language notes link to verification.md and name a command or inventory method', () => {
  for (const note of notes) {
    const path = 'skills/forge/references/' + note
    const body = read(path)
    assertNote(body, path)
    assert.throws(() => assertNote(body.replace(verificationLink, '](missing.md)'), path), {code: 'ERR_ASSERTION'})
    const stripped = body.replace(/`[^`\n]+`/g, 'code').replace(/```[\s\S]*?```/g, '').replace(/^[-*] .+$/gm, '')
    assert.throws(() => assertNote(stripped.replace(verificationLink, '](verification.md)'), path), {code: 'ERR_ASSERTION'})
  }
})

test('remaining language notes stay identical across all five skill roots', () => {
  for (const note of notes) {
    const source = read('skills/forge/references/' + note)
    for (const root of roots) {
      const path = root + '/references/' + note
      assert.equal(read(path), source, path)
    }
  }
})
