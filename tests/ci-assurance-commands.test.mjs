import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')

test('CI still runs the commands docs/assurance.md claims', () => {
  const ci = read('.github/workflows/ci.yml')
  const assurance = read('docs/assurance.md')
  assert.match(assurance, /python3 tests\/recipes\.py/)
  assert.match(assurance, /tests\/iac\.py/)
  assert.match(assurance, /Forge\.tla/)
  assert.match(ci, /node --test tests\/\*\.test\.mjs \.github\/workflows\/scripts\/rerun-unassigned\.test\.mjs/)
  assert.match(ci, /node tests\/stage-v6\.mjs/)
  assert.match(ci, /python3 tests\/recipes\.py/)
  assert.match(ci, /python3 tests\/iac\.py/)
  assert.match(ci, /verify\.cjs/)
  assert.match(ci, /tlc2\.TLC Forge/)
  assert.match(ci, /936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88/)
})
