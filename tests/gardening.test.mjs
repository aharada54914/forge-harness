import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8')
const active = [
  'README.md', 'AGENTS.md', 'docs/assurance.md', 'docs/migration.md',
  'extensions/forge-playbooks/README.md', 'extensions/forge-playbooks/SKILL-GENERATION.md',
  'extensions/forge-playbooks/skills/forge-playbooks/SKILL.md'
]
const retiredCommands = [
  'help', 'windows-path', 'route', 'ping', 'init', 'build-fast', 'daemon', 'batch',
  'doctor', 'manifest', 'plugin', 'hook', 'plan', 'change', 'reconcile', 'impact',
  'worktree', 'retro', 'hotfix', 'ship', 'drift', 'spec-baseline', 'gate-calibration',
  'overdrive', 'unblock', 'domain', 'adr', 'brief', 'sql', 'cloud', 'verify', 'eval',
  'diagnose', 'prove-findings', 'fuzz', 'ui-pbt', 'oracle', 'check-comments',
  'compare', 'measure', 'ablate', 'wfi', 'trail-audit', 'status', 'dashboard',
  'verify-skill', '--help', '-h', '--version', '-V', '--warmup'
]
const retired = new RegExp(
  String.raw`(?<![\w/$:-])(?:forge|(?:\./)?bin/forge\.mjs)\x60?\s+(?:--json\s+)*\x60?(?:${retiredCommands.join('|')})(?![\w-])`
)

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

test('skills/forge stays identical on every host skill path', () => {
  const walk = dir => readFileSync(dir, 'utf8')
  for (const host of ['.agents', '.claude', '.cursor', '.github'])
    assert.equal(walk('skills/forge/SKILL.md'), walk(host + '/skills/forge/SKILL.md'), host)
})

test('Playbooks plugin manifests register the skills folder', () => {
  for (const path of [
    'extensions/forge-playbooks/.claude-plugin/plugin.json',
    'extensions/forge-playbooks/.codex-plugin/plugin.json',
    'extensions/forge-playbooks/.cursor-plugin/plugin.json'
  ]) {
    const manifest = JSON.parse(read(path))
    assert.equal(manifest.skills, './skills/', path)
  }
})

test('Playbooks host skill roots stay on the four discoverable folders', () => {
  const source = read('extensions/forge-playbooks/src/workspace.mjs')
  assert.match(source, /HOST_SKILL_ROOTS=\[\['\.cursor','skills'\],\['\.claude','skills'\],\['\.agents','skills'\],\['\.github','skills'\]\]/)
  assert.match(source, /deliverable:false/)
  assert.match(source, /publishHostSkill/)
})

test('Playbooks generation notes publish host skills and stay non-deliverable', () => {
  const notes = read('extensions/forge-playbooks/SKILL-GENERATION.md')
  assert.match(notes, /verify-<app>/)
  assert.match(notes, /deliverable: false/)
  assert.doesNotMatch(notes, /ホストへの登録は行いません/)
  assert.match(notes, /Launch \/ Doctor \/ Drive \/ Evidence \/ Cleanup \/ Helpers/)
})

test('this repository keeps the Playbooks skill on host paths', () => {
  const plugin = read('extensions/forge-playbooks/skills/forge-playbooks/SKILL.md')
  assert.match(plugin, /verify-<app>/)
  assert.match(plugin, /DRAFT/)
  for (const path of [
    'extensions/forge-playbooks/plugin.json',
    'extensions/forge-playbooks/.claude-plugin/plugin.json',
    'extensions/forge-playbooks/.codex-plugin/plugin.json',
    'extensions/forge-playbooks/.cursor-plugin/plugin.json'
  ]) {
    assert.equal(JSON.parse(read(path)).skills, './skills/', path)
  }
  const host = read('.agents/skills/forge-playbooks/SKILL.md')
  assert.match(host, /extensions\/forge-playbooks\/SKILL-GENERATION\.md/)
  for (const folder of ['.cursor', '.claude', '.agents', '.github']) {
    const skill = `${folder}/skills/forge-playbooks/SKILL.md`
    assert.equal(existsSync(skill), true, skill)
    assert.equal(read(skill), host, skill)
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

test('gardening retired-CLI detector catches v6 invocations and allows v7 /forge prompts', () => {
  for (const bad of [
    'forge plan',
    'forge init',
    'forge status',
    'forge --json compare',
    'node bin/forge.mjs verify'
  ])
    assert.match(bad, retired, bad)
  for (const ok of [
    '/forge plan the migration',
    '/forge verify the output',
    'forge-pb plan',
    'Forge SQL'
  ])
    assert.doesNotMatch(ok, retired, ok)
})
