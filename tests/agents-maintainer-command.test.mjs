import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const command = /node --test tests\/\*\.test\.mjs \.github\/workflows\/scripts\/rerun-unassigned\.test\.mjs/

test('AGENTS.md names the same Node test command CI runs', () => {
  const agents = read('AGENTS.md')
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, command)
  assert.match(agents, command, 'AGENTS.md must name the CI Node test command, including rerun-unassigned.test.mjs')
})

test('dropping the rerun test from AGENTS.md fails the command lock', () => {
  const agents = read('AGENTS.md').replace(
    'node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs',
    'node --test tests/*.test.mjs')
  assert.throws(() => assert.match(agents, command), {code: 'ERR_ASSERTION'})
})
