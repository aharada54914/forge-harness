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

function nextPatch(version) {
  const [major, minor, patch] = version.split('.').map(Number)
  return `${major}.${minor}.${patch + 1}`
}

function writeAllVersions(root, version) {
  for (const file of files) {
    const path = join(root, file)
    if (file.endsWith('.json')) {
      const doc = JSON.parse(readFileSync(path, 'utf8'))
      if (file.endsWith('marketplace.json'))
        doc.plugins.find(entry => entry.name === 'forge-playbooks').version = version
      else if (file.endsWith('package-lock.json')) {
        doc.version = version
        doc.packages[''].version = version
      } else doc.version = version
      writeFileSync(path, JSON.stringify(doc, null, 2) + '\n')
    } else {
      writeFileSync(path, readFileSync(path, 'utf8')
        .replace(/^# Forge Playbooks \S+/m, '# Forge Playbooks ' + version)
        .replace(/forge-playbooks-\d+\.\d+\.\d+\.tgz/g, 'forge-playbooks-' + version + '.tgz'))
    }
  }
}

test('Playbooks version stays in lockstep across package, lockfile, manifests, marketplace and README', () => {
  assertLockstep('.')
})

test('lockstep check fails when one Playbooks version field drifts', t => {
  const root = copyFixture(t)
  const expected = json(root, 'extensions/forge-playbooks/package.json').version
  const drifted = nextPatch(expected)
  const marketplace = json(root, '.claude-plugin/marketplace.json')
  marketplace.plugins.find(entry => entry.name === 'forge-playbooks').version = drifted
  writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify(marketplace, null, 2) + '\n')
  assert.throws(
    () => assertLockstep(root),
    new RegExp('marketplace\\.json must match package\\.json version ' + expected.replaceAll('.', '\\.') +
      '; update every Playbooks version field together')
  )
})

test('coordinated Playbooks version bump keeps the lockstep check green', t => {
  const root = copyFixture(t)
  const next = nextPatch(json(root, 'extensions/forge-playbooks/package.json').version)
  writeAllVersions(root, next)
  assertLockstep(root)
})
