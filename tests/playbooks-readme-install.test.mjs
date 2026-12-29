import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function nodePin(workflowText, label) {
  const doc = parseYaml(workflowText)
  const pins = []
  for (const job of Object.values(doc?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.uses === 'string' && step.uses.split('@')[0].toLowerCase() === 'actions/setup-node')
        pins.push(step.with?.['node-version'])
    }
  }
  assert.equal(pins.length, 1, label + ' must pin one Node version')
  return pins[0]
}

function firstRunSection(readme) {
  const start = readme.indexOf('## 最初の動作確認\n')
  assert.notEqual(start, -1, 'missing first-run section')
  const rest = readme.slice(start + '## 最初の動作確認\n'.length)
  const next = rest.search(/^## /m)
  return next === -1 ? rest : rest.slice(0, next)
}

function assertFirstRun(readme, ciText, playbooksText) {
  const ciPin = nodePin(ciText, 'ci.yml')
  const pbPin = nodePin(playbooksText, 'playbooks.yml')
  assert.equal(pbPin, ciPin, 'playbooks.yml Node pin must match ci.yml')

  const section = firstRunSection(readme)
  const version = section.match(/Node\.js (\d+\.\d+\.\d+)\b/)
  assert(version, 'Playbooks README must state an exact Node.js x.y.z version')
  assert.equal(version[1], ciPin, 'Playbooks README must name the exact CI Node pin ' + ciPin)
  assert.match(section, /リポジトリのルートで/, 'Playbooks README must state commands run from the repository root')

  const block = section.match(/```sh\n([\s\S]*?)\n```/)
  assert(block, 'Playbooks README first-run section must include a sh block')
  const lines = block[1].split('\n').map(line => line.trim()).filter(Boolean)
  assert.deepEqual(lines, [
    'npm --prefix extensions/forge-playbooks ci --ignore-scripts',
    'npm --prefix extensions/forge-playbooks test',
    'npm --prefix extensions/forge-playbooks run demo'
  ], 'Playbooks README first-run block must run only Playbooks install, test, and demo')
}

test('Playbooks README first-run commands match the v7 layout and CI Node pin', () => {
  assert.equal(existsSync('package.json'), false, 'v7 has no root package.json')
  assertFirstRun(
    read('extensions/forge-playbooks/README.md'),
    read('.github/workflows/ci.yml'),
    read('.github/workflows/playbooks.yml')
  )
})

test('first-run check rejects root npm ci variants, Node version prefix drift, and missing demo/test lines', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  const ci = read('.github/workflows/ci.yml')
  const pb = read('.github/workflows/playbooks.yml')

  assert.throws(
    () => assertFirstRun(readme.replace('```sh\n', '```sh\nnpm ci --ignore-scripts\n'), ci, pb),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertFirstRun(readme.replace(/Node\.js (\d+\.\d+\.\d+)/, 'Node.js $10'), ci, pb),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertFirstRun(readme.replace('npm --prefix extensions/forge-playbooks run demo\n', ''), ci, pb),
    {code: 'ERR_ASSERTION'}
  )
})
