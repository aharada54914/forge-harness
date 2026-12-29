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

function markdown(root, recursive = true) {
  assert(!lstatSync(root).isSymbolicLink(), root + ' must not be a symbolic link')
  const out = []
  for (const name of readdirSync(root, {recursive})) {
    const full = join(root, name)
    const stat = lstatSync(full)
    assert(!stat.isSymbolicLink(), full + ' must not be a symbolic link')
    if (stat.isDirectory() || !name.endsWith('.md')) continue
    out.push(full.replaceAll('\\', '/'))
  }
  return out.sort()
}

test('current Playbooks docs do not present retired v6 CLI commands', () => {
  const files = [
    ...markdown('extensions/forge-playbooks', false),
    ...markdown('extensions/forge-playbooks/playbooks'),
    ...markdown('extensions/forge-playbooks/skills')
  ]
  assert(files.includes('extensions/forge-playbooks/ARENA.md'))
  for (const file of files)
    assert.doesNotMatch(read(file), retired, file + ' must not present a retired v6 CLI command as a current step')
})

test('retired v6 CLI detector rejects legacy invocations and allows v7 prompts and forge-pb', () => {
  for (const bad of [
    'forge compare',
    'forge status',
    'forge  compare',
    'forge --json compare',
    'node bin/forge.mjs compare',
    '`forge` `compare`'
  ])
    assert.match(bad, retired, 'expected retired CLI match for: ' + bad)

  for (const ok of [
    '/forge plan the change',
    '/forge compare alternatives',
    'forge compare-more',
    'forge-pb plan',
    'Forge SQL',
    'bin/forge.mjs はありません'
  ])
    assert.doesNotMatch(ok, retired, 'unexpected retired CLI match for: ' + ok)
})
