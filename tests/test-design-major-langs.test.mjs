import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {dirname, join, posix} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const roots = [
  'skills/forge',
  '.agents/skills/forge',
  '.claude/skills/forge',
  '.cursor/skills/forge',
  '.github/skills/forge'
]
const notes = ['typescript.md', 'web.md', 'python.md', 'go.md', 'rust.md', 'jvm.md']

function markdownLinks(body) {
  return [...body.matchAll(/\]\((?!https?:\/\/)([^)#\s]+\.md)(?:#[^)]*)?\)/gi)].map(match => match[1])
}

function codeSpans(body) {
  const spans = []
  for (const match of body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) spans.push(match[1])
  for (const match of body.matchAll(/`([^`\n]+)`/g)) spans.push(match[1])
  return spans
}

function isExecutableCommand(text) {
  const line = text.trim()
  return /^(?:npx|npm|pnpm|yarn|node|python3?|pytest|go|cargo|rustc|mvn|gradlew?|dotnet|tsc|playwright)\b/.test(line)
    || /\s--[A-Za-z]/.test(line)
}

function isInventoryExtraction(text) {
  const line = text.trim()
  return /(?:^|[\s./])(?:[A-Za-z_][\w]*\.)+[A-Za-z_][\w]*/.test(line)
    || /\b[\w.-]+\.(?:json|ya?ml|toml|xml|gradlew?|kts)\b/.test(line)
    || /(?:^|[\s`])\/[A-Za-z]/.test(line)
}

function linksToVerification(notePath, body) {
  const dir = dirname(notePath)
  for (const target of markdownLinks(body)) {
    const resolved = posix.normalize(posix.join(dir.replaceAll('\\', '/'), target))
    if (resolved.endsWith('/references/verification.md') && existsSync(resolved)) return true
  }
  return false
}

function hasCommandOrInventory(body) {
  return codeSpans(body).some(span => isExecutableCommand(span) || isInventoryExtraction(span))
}

function assertNote(notePath, body) {
  assert(linksToVerification(notePath, body), notePath + ' verification.md link')
  assert(hasCommandOrInventory(body), notePath + ' command or inventory extraction')
}

test('major language notes link verification.md and name a command or inventory source', () => {
  for (const name of notes) {
    const notePath = join('skills/forge/references', name)
    const body = read(notePath)
    assertNote(notePath, body)
    assert.throws(() => assertNote(notePath, body.replaceAll('](verification.md)', '](missing.md)')), {code: 'ERR_ASSERTION'})
    const stripped = body.replaceAll(/```[\s\S]*?```/g, '').replaceAll(/`[^`\n]+`/g, '')
    assert.throws(() => assertNote(notePath, stripped), {code: 'ERR_ASSERTION'})
  }
})

test('major language notes stay identical across all five skill roots', () => {
  for (const name of notes) {
    const source = read(join(roots[0], 'references', name))
    for (const root of roots) {
      const path = join(root, 'references', name)
      assert.equal(read(path), source, path)
      assertNote(path, read(path))
    }
  }
})
