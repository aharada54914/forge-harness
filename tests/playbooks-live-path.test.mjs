import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function assertLivePath(readme) {
  assert.doesNotMatch(readme, /(?<!extensions\/forge-playbooks\/)qa\/live\.mjs/,
    'Playbooks README must qualify every qa/live.mjs reference with extensions/forge-playbooks/')
  assert.match(readme, /^node extensions\/forge-playbooks\/qa\/live\.mjs \/path\/to\/chrome$/m,
    'Playbooks README must run node extensions/forge-playbooks/qa/live.mjs /path/to/chrome')
}

test('Playbooks README names the live smoke script under extensions/forge-playbooks', () => {
  assert.equal(existsSync('qa/live.mjs'), false, 'v7 has no root qa/live.mjs')
  assert.equal(existsSync('extensions/forge-playbooks/qa/live.mjs'), true)
  assertLivePath(read('extensions/forge-playbooks/README.md'))
})

test('live path check rejects unqualified qa/live.mjs in either prose or code block', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  assert.throws(
    () => assertLivePath(readme.replace('`extensions/forge-playbooks/qa/live.mjs`', '`qa/live.mjs`')),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertLivePath(readme.replace('node extensions/forge-playbooks/qa/live.mjs', 'node qa/live.mjs')),
    {code: 'ERR_ASSERTION'}
  )
})
