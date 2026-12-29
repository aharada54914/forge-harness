import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const json = file => JSON.parse(read(file))

test('CI workflows and Playbooks engines share one Node pin', () => {
  const pins = []
  for (const name of readdirSync('.github/workflows').filter(file => file.endsWith('.yml')).sort()) {
    const path = join('.github/workflows', name)
    for (const match of read(path).matchAll(/node-version:\s*"([^"]+)"/g))
      pins.push([path, match[1]])
  }
  assert(pins.length >= 4, 'expected Node pins in CI workflows')
  const expected = pins[0][1]
  assert.match(expected, /^\d+\.\d+\.\d+$/)
  for (const [path, version] of pins)
    assert.equal(version, expected, path + ' node-version must match ' + expected)

  const engine = json('extensions/forge-playbooks/package.json').engines.node
  const lockEngine = json('extensions/forge-playbooks/package-lock.json').packages[''].engines.node
  assert.equal(engine, '>=' + expected, 'extensions/forge-playbooks/package.json engines.node must be >=' + expected)
  assert.equal(lockEngine, engine, 'extensions/forge-playbooks/package-lock.json engines.node must match package.json')
})
