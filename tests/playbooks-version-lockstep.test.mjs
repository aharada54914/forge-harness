import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'

const files = [
  'extensions/forge-playbooks/package.json',
  'extensions/forge-playbooks/package-lock.json',
  'extensions/forge-playbooks/plugin.json',
  'extensions/forge-playbooks/.claude-plugin/plugin.json',
  'extensions/forge-playbooks/.codex-plugin/plugin.json',
  'extensions/forge-playbooks/.cursor-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  'extensions/forge-playbooks/README.md'
]

const read = (root, file) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
const json = (root, file) => JSON.parse(read(root, file))

function versions(root) {
  const lock = json(root, 'extensions/forge-playbooks/package-lock.json')
  const marketplace = json(root, '.claude-plugin/marketplace.json')
  const plugin = marketplace.plugins.find(entry => entry.name === 'forge-playbooks')
  assert(plugin, '.claude-plugin/marketplace.json forge-playbooks')
  const readme = read(root, 'extensions/forge-playbooks/README.md')
  const heading = readme.match(/^# Forge Playbooks (\S+)\n/)
  const tarball = readme.match(/forge-playbooks-(\d+\.\d+\.\d+)\.tgz/)
  assert(heading, 'extensions/forge-playbooks/README.md heading')
  assert(tarball, 'extensions/forge-playbooks/README.md tarball')
  return {
    'extensions/forge-playbooks/package.json': json(root, 'extensions/forge-playbooks/package.json').version,
    'extensions/forge-playbooks/package-lock.json': lock.version,
    'extensions/forge-playbooks/package-lock.json packages[""]': lock.packages[''].version,
    'extensions/forge-playbooks/plugin.json': json(root, 'extensions/forge-playbooks/plugin.json').version,
    'extensions/forge-playbooks/.claude-plugin/plugin.json': json(root, 'extensions/forge-playbooks/.claude-plugin/plugin.json').version,
    'extensions/forge-playbooks/.codex-plugin/plugin.json': json(root, 'extensions/forge-playbooks/.codex-plugin/plugin.json').version,
    'extensions/forge-playbooks/.cursor-plugin/plugin.json': json(root, 'extensions/forge-playbooks/.cursor-plugin/plugin.json').version,
    '.claude-plugin/marketplace.json': plugin.version,
    'extensions/forge-playbooks/README.md heading': heading[1],
    'extensions/forge-playbooks/README.md tarball': tarball[1]
  }
}

function assertLockstep(root) {
  const found = versions(root)
  const expected = found['extensions/forge-playbooks/package.json']
  assert.match(expected, /^\d+\.\d+\.\d+$/, 'extensions/forge-playbooks/package.json')
  for (const [path, version] of Object.entries(found))
    assert.equal(version, expected, path + ' must match package.json version ' + expected + '; update every Playbooks version field together')
}

function copyFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'playbooks-version-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  for (const file of files) {
    mkdirSync(join(root, dirname(file)), {recursive: true})
    writeFileSync(join(root, file), readFileSync(file))
  }
  return root
}

test('Playbooks version stays in lockstep across package, lockfile, manifests, marketplace and README', () => {
  assertLockstep('.')
})

test('lockstep check fails when one Playbooks version field drifts', t => {
  const root = copyFixture(t)
  const marketplace = json(root, '.claude-plugin/marketplace.json')
  marketplace.plugins.find(entry => entry.name === 'forge-playbooks').version = '0.1.2'
  writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify(marketplace, null, 2) + '\n')
  assert.throws(
    () => assertLockstep(root),
    /marketplace\.json must match package\.json version 0\.1\.1; update every Playbooks version field together/
  )
})
