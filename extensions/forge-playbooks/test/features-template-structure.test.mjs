import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {draft, renderFeature} from '../src/skills.mjs'
import {generate, HOST_SKILL_ROOTS} from '../src/workspace.mjs'

function fixture(t, files = {'api/routes.ts': ''}) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-feature-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  for (const [file, text] of Object.entries(files)) {
    const path = join(dir, file)
    mkdirSync(join(path, '..'), {recursive: true})
    writeFileSync(path, text)
  }
  return dir
}

function headings(body) {
  return [...body.matchAll(/^(#{1,6} .+)$/gm)].map(match => match[1])
}

test('features template keeps pstack headings and adds smoke, journey and failure-recovery', t => {
  const skill = draft(fixture(t), 'sample').skill
  const feature = renderFeature(skill, skill.scenarios[0].id)
  const found = headings(feature)
  for (const heading of ['## Sub-features', '## How to get to it (user POV)',
    '## Driving it with ' + skill.scenarios[0].driver, '## Gotchas',
    '### Smoke', '### Journey', '### Failure and recovery'])
    assert(found.includes(heading), heading)
  for (const heading of ['### Smoke', '### Journey', '### Failure and recovery'])
    assert.throws(() => {
      const stripped = headings(feature.replace(heading, '### Removed'))
      assert(stripped.includes(heading), heading)
    }, {code: 'ERR_ASSERTION'})
})

test('generated host skills stay DRAFT and not deliverable after the template change', t => {
  const root = fixture(t)
  const created = generate(root, 'sample', {write: true})
  assert.equal(created.status, 'DRAFT')
  assert.equal(created.deliverable, false)
  for (const parts of HOST_SKILL_ROOTS) {
    const feature = readFileSync(join(root, ...parts, 'verify-sample', 'features', 'api.contract.md'), 'utf8')
    for (const heading of ['### Smoke', '### Journey', '### Failure and recovery'])
      assert(headings(feature).includes(heading), heading)
  }
})
