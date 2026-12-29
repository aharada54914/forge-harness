import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')

test('Playbooks README first-run commands match the v7 layout and CI Node pin', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  const ci = read('.github/workflows/ci.yml')
  const pin = ci.match(/node-version: "([^"]+)"/)?.[1]
  assert.equal(typeof pin, 'string', 'ci.yml must pin node-version')
  assert.equal(existsSync('package.json'), false, 'v7 has no root package.json')
  assert.match(readme, new RegExp('Node\\.js ' + pin.replaceAll('.', '\\.')),
    'Playbooks README must name the CI Node pin ' + pin)
  assert.doesNotMatch(readme, /^npm ci$/m,
    'Playbooks README must not run npm ci at the repository root')
  assert.match(readme, /npm --prefix extensions\/forge-playbooks ci --ignore-scripts/)
})
