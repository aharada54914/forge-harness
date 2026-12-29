import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const copies = [
  'skills/forge/references/verification.md',
  '.agents/skills/forge/references/verification.md',
  '.claude/skills/forge/references/verification.md',
  '.cursor/skills/forge/references/verification.md',
  '.github/skills/forge/references/verification.md'
]
const required = {
  '# Drive the changed surface': [],
  '## Plan coverage and improve test design': [
    '### Layer selection',
    '### Journey coverage',
    '### Exploratory findings',
    '### Review-fix feedback'
  ]
}

function headings(body) {
  return [...body.matchAll(/^(#{1,6} .+)$/gm)].map(match => match[1])
}

function section(body, heading) {
  const start = body.indexOf(heading + '\n')
  assert.notEqual(start, -1, heading)
  const rest = body.slice(start + heading.length + 1)
  const next = rest.search(/\n#{1,2} /)
  return next === -1 ? rest : rest.slice(0, next)
}

function assertStructure(body) {
  const found = headings(body)
  for (const [h2, h3s] of Object.entries(required)) {
    assert(found.includes(h2), h2)
    const block = section(body, h2)
    for (const h3 of h3s) assert(block.includes('\n' + h3 + '\n') || block.startsWith(h3 + '\n'), h3)
  }
  assert.match(body, /\]\(verification-skill\.md\)/)
}

test('verification.md keeps required subsections and the verification-skill link', () => {
  const body = read(copies[0])
  assertStructure(body)
  for (const h3 of required['## Plan coverage and improve test design']) {
    assert.throws(() => assertStructure(body.replace(h3, '### Removed')), {code: 'ERR_ASSERTION'})
  }
  assert.throws(() => assertStructure(body.replace('](verification-skill.md)', '](missing.md)')), {code: 'ERR_ASSERTION'})
})

test('all five forge verification.md copies stay identical', () => {
  const source = read(copies[0])
  for (const path of copies) assert.equal(read(path), source, path)
})

function playbookHeadings(path, expected) {
  const found = headings(read(path))
  for (const heading of expected) assert(found.includes(heading), path + ' ' + heading)
}

test('Playbooks coverage notes keep the new structural subsections', () => {
  playbookHeadings('extensions/forge-playbooks/playbooks/proof.md', [
    '## テスト設計をレビューから改善する',
    '### Fix-commit evidence',
    '### One commit per proposal',
    '### Reference-case comparison'
  ])
  playbookHeadings('extensions/forge-playbooks/playbooks/app.md', [
    '## 利用経路とAPI到達率',
    '### Journey coverage',
    '### Exploratory findings'
  ])
  playbookHeadings('extensions/forge-playbooks/playbooks/ui.md', [
    '## ブラウザ試験の順序',
    '### Pin external resources'
  ])
})
