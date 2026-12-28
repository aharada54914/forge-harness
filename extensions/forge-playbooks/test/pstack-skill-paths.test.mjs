import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {generate, discoverVerificationSkills, HOST_SKILL_ROOTS} from '../src/workspace.mjs'
import {draft, renderSkill} from '../src/skills.mjs'

test('renderSkill includes the pstack verification sections', t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-pstack-render-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  const rendered = renderSkill(draft(root, 'sample').skill)
  for (const section of ['## Launch', '## Doctor', '## Drive', '## Evidence', '## Cleanup', '## Helpers'])
    assert(rendered.includes(section), section)
  assert.match(rendered, /features\//)
  assert.match(rendered, /draft until Launch/)
})

test('skill draft --write publishes a pstack-equivalent host skill and keeps the version store', t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-pstack-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  const created = generate(root, 'sample', {write: true})
  assert.equal(created.written, true)
  assert.equal(existsSync(join(root, '.forge-pb/skills/sample/current.json')), true)
  for (const parts of HOST_SKILL_ROOTS) {
    const skill = join(root, ...parts, 'verify-sample', 'SKILL.md')
    const body = readFileSync(skill, 'utf8')
    assert.match(body, /^---\nname: verify-sample\n/)
    for (const section of ['## Launch', '## Doctor', '## Drive', '## Evidence', '## Cleanup', '## Helpers'])
      assert(body.includes(section), section)
    const feature = readFileSync(join(root, ...parts, 'verify-sample', 'features', 'api.contract.md'), 'utf8')
    for (const heading of ['## Sub-features', '## How to get to it (user POV)', '## Driving it with ', '## Gotchas'])
      assert(feature.includes(heading), heading)
  }
  assert.deepEqual(discoverVerificationSkills(root).sort(),
    HOST_SKILL_ROOTS.map(parts => parts.join('/') + '/verify-sample').sort())
  assert.equal(created.status, 'DRAFT')
  assert.equal(created.deliverable, false)
})

test('refresh updates unmodified host skills and refuses a hand edit', t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-pstack-refresh-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  generate(root, 'sample', {write: true})
  mkdirSync(join(root, 'jobs'))
  writeFileSync(join(root, 'jobs/queue.mjs'), '')
  const refreshed = generate(root, 'sample', {refresh: true, write: true, paths: ['jobs/queue.mjs']})
  assert.equal(refreshed.written, true)
  const body = readFileSync(join(root, '.cursor/skills/verify-sample/SKILL.md'), 'utf8')
  assert.match(body, /job\.retry/)
  writeFileSync(join(root, '.cursor/skills/verify-sample/SKILL.md'), body + '\nmanual edit\n')
  mkdirSync(join(root, 'sql'))
  writeFileSync(join(root, 'sql/schema.sql'), '')
  assert.throws(() => generate(root, 'sample', {refresh: true, write: true, paths: ['sql/schema.sql']}), /HOST_SKILL_EXISTS/)
  assert.equal(JSON.parse(readFileSync(join(root, '.forge-pb/skills/sample/current.json'), 'utf8')).version, refreshed.version)
})

test('a conflicting host skill does not advance the version pointer', t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-pstack-conflict-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  mkdirSync(join(root, '.claude/skills/verify-sample'), {recursive: true})
  writeFileSync(join(root, '.claude/skills/verify-sample/SKILL.md'), 'manual skill\n')
  assert.throws(() => generate(root, 'sample', {write: true}), /HOST_SKILL_EXISTS/)
  assert.equal(existsSync(join(root, '.forge-pb/skills/sample/current.json')), false)
  assert.equal(existsSync(join(root, '.cursor/skills/verify-sample/SKILL.md')), false)
})

test('draft without --write does not create host skills or the version store', t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-pstack-dry-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  const draft = generate(root, 'sample')
  assert.equal(draft.written, false)
  assert.equal(existsSync(join(root, '.forge-pb')), false)
  assert.equal(existsSync(join(root, '.cursor/skills/verify-sample')), false)
})
