import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, readdirSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')
const retired = /\bforge (?:init|doctor|plan|verify|verify-skill|gate-calibration|change|manifest|cloud|gate|compare|overdrive|unblock|measure|prove-findings|trail-audit)\b/
const hosts = ['.agents', '.claude', '.cursor', '.github']
const files = [
  'README.md', 'AGENTS.md', 'docs/assurance.md', 'docs/migration.md',
  ...hosts.flatMap(host => [
    `${host}/skills/forge-playbooks/SKILL.md`,
    `${host}/skills/verify-forge/SKILL.md`,
    `${host}/skills/verify-forge-model/SKILL.md`,
    ...readdirSync(`${host}/skills/verify-forge/features`).map(name => `${host}/skills/verify-forge/features/${name}`)
  ])
]

test('current host skills and root docs do not present retired v6 CLI commands', () => {
  for (const file of files) {
    assert.doesNotMatch(read(file), retired, file + ' must not present a retired v6 CLI command as a current step')
  }
})
