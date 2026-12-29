import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const pinned = ['actions/checkout', 'actions/setup-node']

test('checkout and setup-node stay on one SHA across workflows', () => {
  const found = Object.fromEntries(pinned.map(name => [name, []]))
  for (const file of readdirSync('.github/workflows').filter(name => name.endsWith('.yml')).sort()) {
    const path = join('.github/workflows', file)
    for (const match of read(path).matchAll(/uses:\s*(actions\/(?:checkout|setup-node))@([0-9a-f]{40})/g))
      found[match[1]].push([path, match[2]])
  }
  for (const name of pinned) {
    assert(found[name].length >= 1, name + ' pin missing')
    const expected = found[name][0][1]
    for (const [path, sha] of found[name])
      assert.equal(sha, expected, path + ' ' + name + ' must stay on ' + expected)
  }
})
