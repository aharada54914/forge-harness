import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'

const read = (base, file) => readFileSync(join(base, file), 'utf8').replaceAll('\r\n', '\n')
const json = (base, file) => JSON.parse(read(base, file))
const manifests = [
  'extensions/forge-playbooks/plugin.json',
  'extensions/forge-playbooks/.claude-plugin/plugin.json',
  'extensions/forge-playbooks/.codex-plugin/plugin.json',
  'extensions/forge-playbooks/.cursor-plugin/plugin.json'
]
const files = [...manifests, '.claude-plugin/marketplace.json']

function assertDescriptionLockstep(base) {
  const expected = json(base, manifests[0]).description
  assert.equal(typeof expected, 'string')
  assert(expected.trim().length > 0, manifests[0] + ' description')
  for (const path of manifests)
    assert.equal(json(base, path).description, expected, path + ' description must match plugin.json')
  const marketplace = json(base, '.claude-plugin/marketplace.json')
  const plugins = marketplace.plugins.filter(entry => entry.name === 'forge-playbooks')
  assert.equal(plugins.length, 1, '.claude-plugin/marketplace.json must list forge-playbooks exactly once')
  assert.equal(plugins[0].description, expected, '.claude-plugin/marketplace.json description must match plugin.json')
  if (marketplace.plugins.length === 1)
    assert.equal(marketplace.description, expected, '.claude-plugin/marketplace.json root description must match plugin.json')
}

function copyFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'playbooks-description-'))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  for (const file of files) {
    mkdirSync(join(base, dirname(file)), {recursive: true})
    writeFileSync(join(base, file), readFileSync(file))
  }
  return base
}

test('Playbooks plugin manifests and marketplace share one description', () => {
  assertDescriptionLockstep('.')
})

test('description lockstep catches drift and duplicate entries while allowing multi-plugin marketplace descriptions', t => {
  const driftBase = copyFixture(t)
  const drifted = json(driftBase, '.claude-plugin/marketplace.json')
  drifted.plugins[0].description = 'drifted'
  writeFileSync(join(driftBase, '.claude-plugin/marketplace.json'), JSON.stringify(drifted, null, 2) + '\n')
  assert.throws(() => assertDescriptionLockstep(driftBase), /marketplace\.json description must match/)

  const dupBase = copyFixture(t)
  const dup = json(dupBase, '.claude-plugin/marketplace.json')
  dup.plugins.push({...dup.plugins[0], description: 'stale duplicate'})
  writeFileSync(join(dupBase, '.claude-plugin/marketplace.json'), JSON.stringify(dup, null, 2) + '\n')
  assert.throws(() => assertDescriptionLockstep(dupBase), /exactly once/)

  const multiBase = copyFixture(t)
  const multi = json(multiBase, '.claude-plugin/marketplace.json')
  multi.description = 'Forge extensions marketplace'
  multi.plugins.push({name: 'second-plugin', description: 'Second plugin'})
  writeFileSync(join(multiBase, '.claude-plugin/marketplace.json'), JSON.stringify(multi, null, 2) + '\n')
  assertDescriptionLockstep(multiBase)
})
