import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function assertSameNodeTestCommand(ciText, agentsText) {
  const doc = parseYaml(ciText)
  const steps = doc?.jobs?.['quality-and-anti-tamper']?.steps ?? []
  const ciCommands = steps
    .filter(step => typeof step?.run === 'string' && /^node --test\b/.test(step.run.trim()))
    .map(step => step.run.trim())
  assert.equal(ciCommands.length, 1, 'ci.yml quality-and-anti-tamper must run one node --test command')
  assert(ciCommands[0].includes('rerun-unassigned.test.mjs'), 'ci.yml node --test command must include rerun-unassigned.test.mjs')

  const strippedAgents = agentsText.replace(/<!--[\s\S]*?-->/g, '')
  const agentsCommands = [...strippedAgents.matchAll(/^Run (node --test .+?) before submitting changes\./gm)]
    .map(match => match[1].trim())
  assert.deepEqual(agentsCommands, ciCommands,
    'AGENTS.md must name the exact Node test command CI runs, including rerun-unassigned.test.mjs')
}

test('AGENTS.md names the exact Node test command CI runs', () => {
  assertSameNodeTestCommand(read('.github/workflows/ci.yml'), read('AGENTS.md'))
})

test('command lock fails on AGENTS drift, CI comment-out, extra CI args, or HTML-commented AGENTS line', () => {
  const ci = read('.github/workflows/ci.yml')
  const agents = read('AGENTS.md')

  assert.throws(
    () => assertSameNodeTestCommand(ci, agents.replaceAll(' .github/workflows/scripts/rerun-unassigned.test.mjs', '')),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertSameNodeTestCommand(ci.replace(/(- run: node --test [^\n]+)/, '# $1'), agents),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertSameNodeTestCommand(ci.replace(/(run: node --test [^\n]+)/, '$1 extra.test.mjs'), agents),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertSameNodeTestCommand(ci, agents.replace(/^(Run node --test .+)$/m, '<!-- $1 -->')),
    {code: 'ERR_ASSERTION'}
  )
})
