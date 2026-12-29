import test from 'node:test'
import assert from 'node:assert/strict'
import {lstatSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const skillRoots = [
  'skills',
  '.agents/skills',
  '.claude/skills',
  '.cursor/skills',
  '.github/skills',
  'extensions/forge-playbooks/skills'
]

function skillFiles(root) {
  const out = []
  for (const name of readdirSync(root, {recursive: true})) {
    const full = join(root, name)
    const stat = lstatSync(full)
    assert(!stat.isSymbolicLink(), full + ' must not be a symbolic link')
    if (stat.isFile() && name.endsWith('SKILL.md')) out.push(full.replaceAll('\\', '/'))
  }
  return out.sort()
}

function assertValidFrontmatter(body, label) {
  const match = body.match(/^---\n([\s\S]*?)\n---\n/)
  assert(match, label + ' must start with YAML frontmatter delimited by ---')
  const fields = new Map()
  for (const rawLine of match[1].split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const sep = line.indexOf(':')
    assert(sep > 0, label + ' invalid frontmatter line: ' + line)
    const key = line.slice(0, sep).trim()
    const value = line.slice(sep + 1).trim()
    assert(value.length > 0, label + ' frontmatter key ' + key + ' must have a value')
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    if (!quoted) {
      assert(!value.includes(': '), label + ' unquoted frontmatter value for ' + key + ' contains ": " (invalid YAML): ' + value)
      assert(!value.endsWith(':'), label + ' unquoted frontmatter value for ' + key + ' ends with ":" (invalid YAML): ' + value)
    }
    fields.set(key, quoted ? value.slice(1, -1) : value)
  }
  assert(fields.get('name')?.trim(), label + ' frontmatter must define non-empty name')
  assert(fields.get('description')?.trim(), label + ' frontmatter must define non-empty description')
}

test('all shipped and host SKILL.md files have valid YAML frontmatter', () => {
  const files = skillRoots.flatMap(skillFiles)
  assert(files.length >= 13, 'expected shipped and host SKILL.md files')
  for (const file of files) assertValidFrontmatter(read(file), file)
})

test('frontmatter check rejects unquoted colon-space scalar values', () => {
  const bad = [
    '---',
    'name: verify-forge',
    'description: Drive forge-harness the way a user does: install the forge skill.',
    '---',
    '',
    '# Verify',
    ''
  ].join('\n')
  assert.throws(() => assertValidFrontmatter(bad, 'bad'), /invalid YAML/)
})
