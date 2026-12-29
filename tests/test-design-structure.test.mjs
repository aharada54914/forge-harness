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

const skillCopies = [
  'skills/forge/SKILL.md',
  '.agents/skills/forge/SKILL.md',
  '.claude/skills/forge/SKILL.md',
  '.cursor/skills/forge/SKILL.md',
  '.github/skills/forge/SKILL.md'
]

function flat(body) {
  return body.replace(/\s+/g, ' ')
}

function subsection(body, heading) {
  const start = body.indexOf(heading + '\n')
  assert.notEqual(start, -1, heading)
  const rest = body.slice(start + heading.length + 1)
  const next = rest.search(/\n#{1,3} /)
  return next === -1 ? rest : rest.slice(0, next)
}

function bullet(body, label) {
  const start = body.search(new RegExp('^- ' + label + ':', 'm'))
  assert.notEqual(start, -1, label)
  const rest = body.slice(start)
  const next = rest.search(/\n- |\n## /)
  return next === -1 ? rest : rest.slice(0, next)
}

function assertPlanCoverageImpact(body) {
  const block = flat(section(body, '## Plan coverage and improve test design'))
  assert.match(block, /before editing/i)
  assert.match(block, /consumers/i)
  assert.match(block, /callers/i)
  assert.match(block, /adjacent features/i)
  assert.match(block, /regression scope/i)
  assert.match(block, /\bminimal\b/)
  assert.match(block, /\btargeted\b/)
  assert.match(block, /\bfull\b/)
  assert.match(block, /will not be checked/i)
}

function assertReportBuckets(body) {
  const block = flat(section(body, '## Verify changes'))
  assert.match(block, /\bverified\b/i)
  assert.match(block, /unverified/i)
  assert.match(block, /with (?:the |a )?reason/i)
  assert.match(block, /out[- ]of[- ]scope/i)
  assert.match(block, /not[- ]run|was not run|were not run/i)
  assert.match(block, /never reported as (?:a )?pass|never report.{0,40}as (?:a )?pass/i)
}

function assertSameSessionTests(body) {
  const text = flat(body)
  assert.match(text, /same session/i)
  assert.match(text, /supporting evidence only/i)
  assert.match(text, /acceptance|AC-derived/i)
  assert.match(text, /real UI|CLI|API/i)
  assert.match(text, /independent review/i)
  assert.match(text, /rewritten to match the implementation/i)
}

function assertBugFixRootCause(body) {
  const item = flat(bullet(body, 'Bug fix'))
  assert.match(item, /root cause lives/i)
  assert.match(item, /requirement/)
  assert.match(item, /design/)
  assert.match(item, /\bcode\b/)
  assert.match(item, /evidence/i)
  assert.match(item, /upstream/i)
  assert.match(item, /spec(?:ification)? or design fix|spec\/design fix/i)
}

function assertPastDefectShape(body) {
  const block = flat(subsection(body, '### Review-fix feedback'))
  assert.match(block, /symptom/i)
  assert.match(block, /trigger condition/i)
  assert.match(block, /root-cause location/i)
  assert.match(block, /\bfix\b/i)
  assert.match(block, /recurrence prevention/i)
  assert.match(block, /rule or test|rule\/test/i)
  assert.match(block, /auto-updated ledger|automatically updated ledger/i)
}

function assertNoCeremonyRequirement(body, label) {
  const text = flat(body)
  assert.doesNotMatch(
    text,
    /(?:require|requires|required|must|shall).{0,80}(?:hooks?|locks?|hash[- ]pin(?:ning)?|hash[- ]seal(?:ing)?|evidence signing)/i,
    label
  )
  assert.doesNotMatch(
    text,
    /(?:hooks?|locks?|hash[- ]pin(?:ning)?|hash[- ]seal(?:ing)?|evidence signing).{0,80}(?:required|must|shall)/i,
    label
  )
}

test('plan coverage lists affected consumers and regression scope before editing', () => {
  for (const path of copies) {
    const body = read(path)
    assertPlanCoverageImpact(body)
  }
  const stripped = read(copies[0]).replace(
    /Before editing,[\s\S]*?will not be\s+checked\./,
    ''
  )
  assert.throws(() => assertPlanCoverageImpact(stripped), {code: 'ERR_ASSERTION'})
})

test('report keeps verified, unverified and out-of-scope distinct', () => {
  for (const path of skillCopies) {
    const body = read(path)
    assertReportBuckets(body)
  }
  const stripped = read(skillCopies[0]).replace(
    /In that report,[\s\S]*?as a\s+pass\./,
    ''
  )
  assert.throws(() => assertReportBuckets(stripped), {code: 'ERR_ASSERTION'})
})

test('verification does not treat same-session agent-written tests as sole evidence', () => {
  for (const path of copies) {
    const body = read(path)
    assertSameSessionTests(body)
  }
  const stripped = read(copies[0]).replace(
    /Tests the agent writes[\s\S]*?say so in the\s+report\./,
    ''
  )
  assert.throws(() => assertSameSessionTests(stripped), {code: 'ERR_ASSERTION'})
})

test('bug fix records root-cause location and proposes spec fix when cause is upstream', () => {
  for (const path of skillCopies) {
    const body = read(path)
    assertBugFixRootCause(body)
  }
  const stripped = read(skillCopies[0]).replace(
    /Record where the root cause lives[\s\S]*?only\s+patching code\./,
    ''
  )
  assert.throws(() => assertBugFixRootCause(stripped), {code: 'ERR_ASSERTION'})
})

test('review-fix feedback uses a consistent past-defect record shape', () => {
  for (const path of copies) {
    const body = read(path)
    assertPastDefectShape(body)
  }
  const stripped = read(copies[0]).replace(
    /Record each recurring past defect[\s\S]*?auto-updated\s+ledger\./,
    ''
  )
  assert.throws(() => assertPastDefectShape(stripped), {code: 'ERR_ASSERTION'})
})

test('new guidance does not require hooks, locks or hash pinning', () => {
  for (const path of [...copies, ...skillCopies]) {
    assertNoCeremonyRequirement(read(path), path)
  }
  const poisoned = read(copies[0]) + '\nHash pinning is required before verification.\n'
  assert.throws(() => assertNoCeremonyRequirement(poisoned, 'poisoned'), {code: 'ERR_ASSERTION'})
})

test('all five forge SKILL.md copies stay identical', () => {
  const source = read(skillCopies[0])
  for (const path of skillCopies) assert.equal(read(path), source, path)
})
