import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function pinnedV6Commit(playbooksWorkflow) {
  const doc = parseYaml(playbooksWorkflow)
  for (const job of Object.values(doc?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (step?.with?.path === 'v6-consumer' && typeof step?.with?.ref === 'string') {
        assert.match(step.with.ref, /^[0-9a-f]{40}$/, 'playbooks.yml v6-consumer ref must be a 40-hex SHA')
        return step.with.ref
      }
    }
  }
  assert.fail('playbooks.yml must check out the pinned v6-consumer commit')
}

function assertHarnessReadme(readme, pin) {
  assert.doesNotMatch(readme, /qa\/harness\.mjs \.\/?(?:\s|$)/m,
    'Playbooks README must not pass the v7 repository root to qa/harness.mjs')
  const blocks = [...readme.matchAll(/```sh\n([\s\S]*?)\n```/g)]
    .map(match => match[1])
    .filter(block => block.includes('qa/harness.mjs'))
  assert.equal(blocks.length, 1, 'Playbooks README must include one qa/harness.mjs sh block')
  const lines = blocks[0].split('\n').map(line => line.trim()).filter(Boolean)
  assert.deepEqual(lines, [
    '(',
    'set -eu',
    'v6=$(mktemp -d)',
    "trap 'rm -rf \"$v6\"' EXIT",
    'git clone --filter=blob:none https://github.com/aharada54914/forge-harness.git "$v6"',
    `git -C "$v6" checkout --detach ${pin}`,
    'npm --prefix "$v6" ci --ignore-scripts',
    'node extensions/forge-playbooks/qa/harness.mjs "$v6"',
    ')'
  ], 'Playbooks README harness block must run against a cleaned temp checkout of pinned commit ' + pin)
}

test('Playbooks README runs the v6 bridge harness against the pinned consumer', () => {
  assert.equal(existsSync('bin/forge.mjs'), false, 'v7 has no Forge CLI')
  const pin = pinnedV6Commit(read('.github/workflows/playbooks.yml'))
  assertHarnessReadme(read('extensions/forge-playbooks/README.md'), pin)
})

test('harness check rejects checkout main and root-dot invocations while allowing relative paths like ../../v6-consumer', () => {
  const readme = read('extensions/forge-playbooks/README.md')
  const pin = pinnedV6Commit(read('.github/workflows/playbooks.yml'))

  assert.throws(
    () => assertHarnessReadme(readme.replace(`checkout --detach ${pin}`, 'checkout main'), pin),
    {code: 'ERR_ASSERTION'}
  )
  assert.throws(
    () => assertHarnessReadme(readme.replace('qa/harness.mjs "$v6"', 'qa/harness.mjs .'), pin),
    {code: 'ERR_ASSERTION'}
  )
  assert.doesNotMatch('node qa/harness.mjs ../../v6-consumer\n', /qa\/harness\.mjs \.\/?(?:\s|$)/m)
})
