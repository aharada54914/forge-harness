import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')
const pin = '5a94f7de4f27fbf7c6b6991d0697a34a3909eca2'

test('Playbooks README runs the v6 bridge harness against the pinned consumer', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  assert.equal(existsSync('bin/forge.mjs'), false, 'v7 has no Forge CLI')
  assert.doesNotMatch(readme, /qa\/harness\.mjs \./,
    'Playbooks README must not pass the v7 repository root to qa/harness.mjs')
  assert.match(readme, new RegExp(pin),
    'Playbooks README must name the pinned v6 consumer ' + pin)
  assert.match(readme, /qa\/harness\.mjs \/tmp\/forge-v6/)
})
