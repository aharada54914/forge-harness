import test from 'node:test'
import assert from 'node:assert/strict'
import {lstatSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const commands = [
  'help', 'windows-path', 'route', 'ping', 'init', 'build-fast', 'daemon', 'batch',
  'doctor', 'manifest', 'plugin', 'hook', 'plan', 'change', 'reconcile', 'impact',
  'worktree', 'retro', 'hotfix', 'ship', 'drift', 'spec-baseline', 'gate-calibration',
  'overdrive', 'unblock', 'domain', 'adr', 'brief', 'sql', 'cloud', 'verify', 'eval',
  'diagnose', 'prove-findings', 'fuzz', 'ui-pbt', 'oracle', 'check-comments',
  'compare', 'measure', 'ablate', 'wfi', 'trail-audit', 'status', 'dashboard',
  'verify-skill', '--help', '-h', '--version', '-V', '--warmup'
]
const retired = new RegExp(
  String.raw`(?<![\w/$:-])(?:forge|(?:\./)?bin/forge\.mjs)\x60?\s+(?:--json\s+)*\x60?(?:${commands.join('|')})(?![\w-])`
)
const hosts = ['.agents', '.claude', '.cursor', '.github']

function markdown(root) {
  assert(!lstatSync(root).isSymbolicLink(), root + ' must not be a symbolic link')
  const out = []
  for (const name of readdirSync(root, {recursive: true})) {
    const full = join(root, name)
    const stat = lstatSync(full)
    assert(!stat.isSymbolicLink(), full + ' must not be a symbolic link')
    if (stat.isDirectory() || !name.endsWith('.md')) continue
    out.push(full.replaceAll('\\', '/'))
  }
  return out.sort()
}

test('current host skills and root docs do not present retired v6 CLI commands', () => {
  const files = [
    'README.md', 'AGENTS.md', 'docs/assurance.md', 'docs/migration.md',
    ...hosts.flatMap(host => [
      `${host}/skills/forge-playbooks/SKILL.md`,
      `${host}/skills/verify-forge/SKILL.md`,
      `${host}/skills/verify-forge-model/SKILL.md`,
      ...markdown(`${host}/skills/verify-forge/features`)
    ])
  ]
  for (const file of files) {
    assert(!lstatSync(file).isSymbolicLink(), file + ' must not be a symbolic link')
    assert.doesNotMatch(read(file), retired, file + ' must not present a retired v6 CLI command as a current step')
  }
})

test('full-scan detector rejects all v6 CLI forms while allowing /forge prompts and forge-pb', () => {
  for (const bad of [
    'forge status',
    'forge plugin install',
    'forge  verify',
    'forge --json compare',
    'node bin/forge.mjs compare',
    'forge trail-audit CHG-123'
  ])
    assert.match(bad, retired, 'expected retired CLI match for: ' + bad)

  for (const ok of [
    '/forge plan a migration for orders',
    '/forge verify the checkout flow',
    'forge compare-more',
    'forge-pb plan',
    'Forge SQL'
  ])
    assert.doesNotMatch(ok, retired, 'unexpected retired CLI match for: ' + ok)
})
