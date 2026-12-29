import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'

const requiredPackedFiles = [
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  'skills/forge-playbooks/SKILL.md'
]

function assertPackedManifests(paths) {
  const set = new Set(paths)
  for (const required of requiredPackedFiles)
    assert(set.has(required), 'npm pack tarball must include ' + required)
}

test('npm pack for Forge Playbooks includes all four host plugin manifests and SKILL.md', () => {
  const win = process.platform === 'win32'
  const out = execFileSync(win ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
    cwd: 'extensions/forge-playbooks',
    encoding: 'utf8',
    shell: win
  })
  const [pkg] = JSON.parse(out)
  assertPackedManifests(pkg.files.map(entry => entry.path))
})

test('pack manifest check fails if plugin.json or .cursor-plugin/plugin.json is omitted', () => {
  assert.throws(
    () => assertPackedManifests(requiredPackedFiles.filter(path => path !== 'plugin.json')),
    /must include plugin\.json/
  )
  assert.throws(
    () => assertPackedManifests(requiredPackedFiles.filter(path => path !== '.cursor-plugin/plugin.json')),
    /must include \.cursor-plugin\/plugin\.json/
  )
})
