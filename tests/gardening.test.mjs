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

test('Playbooks --write publishes host skills and stays non-deliverable', async () => {
  const {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync} = await import('node:fs')
  const {tmpdir} = await import('node:os')
  const {join} = await import('node:path')
  const {generate, HOST_SKILL_ROOTS} = await import('../extensions/forge-playbooks/src/workspace.mjs')
  assert.deepEqual(HOST_SKILL_ROOTS.map(parts => parts.join('/')).sort(),
    ['.agents/skills', '.claude/skills', '.cursor/skills', '.github/skills'])
  const root = mkdtempSync(join(tmpdir(), 'forge-garden-'))
  try {
    mkdirSync(join(root, 'api'))
    writeFileSync(join(root, 'api/a.ts'), '')
    const created = generate(root, 'sample', {write: true})
    assert.equal(created.status, 'DRAFT')
    assert.equal(created.deliverable, false)
    for (const parts of HOST_SKILL_ROOTS) {
      const skill = join(root, ...parts, 'verify-sample', 'SKILL.md')
      assert.equal(existsSync(skill), true, skill)
      const body = readFileSync(skill, 'utf8')
      for (const section of ['## Launch', '## Doctor', '## Drive', '## Evidence', '## Cleanup', '## Helpers'])
        assert(body.includes(section), section)
      assert.equal(existsSync(join(root, ...parts, 'verify-sample', 'features', 'README.md')), true)
    }
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})

test('this repository keeps project verification skills on host paths', () => {
  for (const host of ['.cursor', '.claude', '.agents', '.github']) {
    for (const name of ['verify-forge', 'verify-forge-model']) {
      const skill = `${host}/skills/${name}/SKILL.md`
      assert.equal(existsSync(skill), true, skill)
    }
    const empirical = read(`${host}/skills/verify-forge/SKILL.md`)
    for (const section of ['## Launch', '## Doctor', '## Drive', '## Evidence', '## Cleanup', '## Helpers'])
      assert(empirical.includes(section), host + ' ' + section)
    assert.equal(existsSync(`${host}/skills/verify-forge/features/README.md`), true)
    assert.equal(read(`${host}/skills/verify-forge/SKILL.md`), read('.agents/skills/verify-forge/SKILL.md'))
    assert.equal(read(`${host}/skills/verify-forge-model/SKILL.md`), read('.agents/skills/verify-forge-model/SKILL.md'))
  }
})
