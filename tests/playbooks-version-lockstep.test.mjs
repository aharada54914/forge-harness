import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'

const pb = 'extensions/forge-playbooks/'
const tarballPattern = /forge-playbooks-(\d[^\s/`'"]*?)\.tgz(?![.\w-])/g

const files = [
  pb + 'package.json',
  pb + 'package-lock.json',
  pb + 'plugin.json',
  pb + '.claude-plugin/plugin.json',
  pb + '.codex-plugin/plugin.json',
  pb + '.cursor-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  pb + 'README.md'
]

const read = (root, file) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
const json = (root, file) => JSON.parse(read(root, file))

function versions(root) {
  const lock = json(root, pb + 'package-lock.json')
  assert(lock.packages && lock.packages[''], pb + 'package-lock.json packages[""]')
  const marketplace = json(root, '.claude-plugin/marketplace.json')
  const plugins = marketplace.plugins.filter(entry => entry.name === 'forge-playbooks')
  assert.equal(plugins.length, 1, '.claude-plugin/marketplace.json must list forge-playbooks exactly once')
  const readme = read(root, pb + 'README.md')
  const heading = readme.match(/^# Forge Playbooks (\S+)[ \t]*(?:\n|$)/)
  assert(heading, pb + 'README.md heading')
  const tarballs = [...readme.matchAll(tarballPattern)]
  assert(tarballs.length > 0, pb + 'README.md tarball')
  return {
    [pb + 'package.json']: json(root, pb + 'package.json').version,
    [pb + 'package-lock.json']: lock.version,
    [pb + 'package-lock.json packages[""]']: lock.packages[''].version,
    [pb + 'plugin.json']: json(root, pb + 'plugin.json').version,
    [pb + '.claude-plugin/plugin.json']: json(root, pb + '.claude-plugin/plugin.json').version,
    [pb + '.codex-plugin/plugin.json']: json(root, pb + '.codex-plugin/plugin.json').version,
    [pb + '.cursor-plugin/plugin.json']: json(root, pb + '.cursor-plugin/plugin.json').version,
    '.claude-plugin/marketplace.json': plugins[0].version,
    [pb + 'README.md heading']: heading[1],
    ...Object.fromEntries(tarballs.map((match, index) => [pb + 'README.md tarball ' + (index + 1), match[1]]))
  }
}

function assertLockstep(root) {
  const found = versions(root)
  const expected = found[pb + 'package.json']
  assert.match(expected, /^\d+\.\d+\.\d+$/, pb + 'package.json')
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
        .replace(tarballPattern, 'forge-playbooks-' + version + '.tgz'))
    }
  }
}

const editJson = update => (text, version) => {
  const doc = JSON.parse(text)
  update(doc, version)
  return JSON.stringify(doc, null, 2) + '\n'
}

const setVersion = editJson((doc, version) => { doc.version = version })
const setMarketplaceVersion = editJson((doc, version) => {
  doc.plugins.find(entry => entry.name === 'forge-playbooks').version = version
})

const driftCases = [
  ['package-lock.json', pb + 'package-lock.json', pb + 'package-lock.json', setVersion],
  ['package-lock.json packages[""]', pb + 'package-lock.json', pb + 'package-lock.json packages[""]',
    editJson((doc, version) => { doc.packages[''].version = version })],
  ...['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json']
    .map(name => [name, pb + name, pb + name, setVersion]),
  ['marketplace.json', '.claude-plugin/marketplace.json', '.claude-plugin/marketplace.json', setMarketplaceVersion],
  ['README heading', pb + 'README.md', pb + 'README.md heading',
    (text, version) => text.replace(/^# Forge Playbooks \S+/m, '# Forge Playbooks ' + version)],
  ['first README tarball', pb + 'README.md', pb + 'README.md tarball 1',
    (text, version) => text.replace(tarballPattern, 'forge-playbooks-' + version + '.tgz')],
  ['additional README tarball', pb + 'README.md', pb + 'README.md tarball 2',
    (text, version) => text + '\nnpm install /path/to/forge-playbooks-' + version + '.tgz\n']
]

test('Playbooks version stays in lockstep across package, lockfile, manifests, marketplace and README', () => {
  assertLockstep('.')
})

for (const [name, file, label, edit] of driftCases) {
  test('lockstep check fails when only ' + name + ' drifts', t => {
    const root = copyFixture(t)
    const expected = json(root, pb + 'package.json').version
    const drifted = nextPatch(expected)
    writeFileSync(join(root, file), edit(read(root, file), drifted))
    assert.throws(
      () => assertLockstep(root),
      error => error.message.startsWith(label + ' must match package.json version ' + expected + '; update every Playbooks version field together')
    )
  })
}

test('coordinated Playbooks version bump keeps the lockstep check green and still catches drift', t => {
  const root = copyFixture(t)
  const next = nextPatch(json(root, pb + 'package.json').version)
  writeAllVersions(root, next)
  assert.equal(json(root, pb + 'package.json').version, next)
  assertLockstep(root)
  const drifted = nextPatch(next)
  writeFileSync(join(root, '.claude-plugin/marketplace.json'), setMarketplaceVersion(read(root, '.claude-plugin/marketplace.json'), drifted))
  assert.throws(
    () => assertLockstep(root),
    error => error.message.startsWith('.claude-plugin/marketplace.json must match package.json version ' + next + '; update every Playbooks version field together')
  )
})
