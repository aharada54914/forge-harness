import test from 'node:test'
import assert from 'node:assert/strict'
import {lstatSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const hosts = ['.agents', '.claude', '.cursor', '.github']
const source = '.agents/skills/verify-forge'
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function files(root) {
  return readdirSync(root, {recursive: true})
    .filter(name => lstatSync(join(root, name)).isFile())
    .map(name => name.replaceAll('\\', '/'))
    .sort()
}

test('verify-forge skill and feature map stay identical on every host skill path', () => {
  const expected = files(source)
  assert(expected.includes('SKILL.md'), source + '/SKILL.md')
  assert(expected.includes('features/README.md'), source + '/features/README.md')
  const body = Object.fromEntries(expected.map(name => [name, read(join(source, name))]))
  for (const host of hosts) {
    const root = host + '/skills/verify-forge'
    assert.deepEqual(files(root), expected, root + ' must keep the same verify-forge files; copy the feature map with the skill')
    for (const name of expected)
      assert.equal(read(join(root, name)), body[name], root + '/' + name + ' must match ' + source + '/' + name)
  }
})
