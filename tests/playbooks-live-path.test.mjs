import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')

test('Playbooks README names the live smoke script under extensions/forge-playbooks', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  assert.equal(existsSync('qa/live.mjs'), false, 'v7 has no root qa/live.mjs')
  assert.equal(existsSync('extensions/forge-playbooks/qa/live.mjs'), true)
  assert.doesNotMatch(readme, /ルートで`qa\/live\.mjs`/,
    'Playbooks README must not send readers to a root qa/live.mjs')
  assert.match(readme, /extensions\/forge-playbooks\/qa\/live\.mjs/)
})
