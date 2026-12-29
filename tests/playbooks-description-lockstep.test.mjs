import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const json = file => JSON.parse(read(file))
const manifests = [
  'extensions/forge-playbooks/plugin.json',
  'extensions/forge-playbooks/.claude-plugin/plugin.json',
  'extensions/forge-playbooks/.codex-plugin/plugin.json',
  'extensions/forge-playbooks/.cursor-plugin/plugin.json'
]

test('Playbooks plugin manifests and marketplace share one description', () => {
  const expected = json(manifests[0]).description
  assert.equal(typeof expected, 'string')
  assert(expected.length > 0, manifests[0] + ' description')
  for (const path of manifests)
    assert.equal(json(path).description, expected, path + ' description must match plugin.json')
  const marketplace = json('.claude-plugin/marketplace.json')
  const plugin = marketplace.plugins.find(entry => entry.name === 'forge-playbooks')
  assert(plugin, '.claude-plugin/marketplace.json forge-playbooks')
  assert.equal(plugin.description, expected, '.claude-plugin/marketplace.json description must match plugin.json')
  assert.equal(marketplace.description, expected, '.claude-plugin/marketplace.json root description must match plugin.json')
})
