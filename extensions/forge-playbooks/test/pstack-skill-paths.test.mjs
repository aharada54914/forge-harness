import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {generate, discoverVerificationSkills, HOST_SKILL_ROOTS} from '../src/workspace.mjs'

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
