import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')
const active = [
  'README.md', 'AGENTS.md', 'docs/assurance.md', 'docs/migration.md',
  'extensions/forge-playbooks/README.md', 'extensions/forge-playbooks/SKILL-GENERATION.md',
  'extensions/forge-playbooks/skills/forge-playbooks/SKILL.md'
]
const retired = /\bforge (?:init|doctor|plan|verify|verify-skill|gate-calibration|change|manifest|cloud|gate)\b/

test('active docs do not present retired v6 CLI commands as current steps', () => {
  for (const file of active) {
    const body = read(file)
    assert.doesNotMatch(body, retired, file)
  }
})

test('wording-only guidance test is retired', () => {
  assert.equal(existsSync('tests/test-guidance.test.mjs'), false)
})

test('CI workflow is Ubuntu-first and does not re-run the v6 OS matrix', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /runs-on: ubuntu-latest/)
  assert.doesNotMatch(ci, /macos-latest|windows-latest|windows-11-arm/)
  assert.doesNotMatch(ci, /matrix-posix|windows-dual-shell|windows-native-isolation/)
  assert.match(ci, /node tests\/stage-v6\.mjs/)
})

test('skills/forge and .agents/skills/forge stay identical', () => {
  const walk = dir => readFileSync(dir, 'utf8')
  assert.equal(walk('skills/forge/SKILL.md'), walk('.agents/skills/forge/SKILL.md'))
})
