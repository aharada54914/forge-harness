import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'

const hosts = ['.agents', '.claude', '.cursor', '.github']
const source = '.agents/skills/verify-forge'
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function files(root) {
  assert(!lstatSync(root).isSymbolicLink(), root + ' must not be a symbolic link')
  const out = []
  for (const name of readdirSync(root, {recursive: true})) {
    const full = join(root, name)
    const stat = lstatSync(full)
    assert(!stat.isSymbolicLink(), full + ' must not be a symbolic link')
    if (stat.isDirectory()) continue
    assert(stat.isFile(), full + ' must be a regular file')
    out.push(name.replaceAll('\\', '/'))
  }
  return out.sort()
}

function assertLocalLinks(root, relFile) {
  const full = join(root, relFile)
  for (const match of read(full).matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
    const target = resolve(dirname(full), match[1])
    assert(!lstatSync(target).isSymbolicLink(), full + ' link target must not be a symlink: ' + match[1])
    assert(lstatSync(target).isFile(), full + ' broken local link: ' + match[1])
  }
}

function assertVerifyForgeLockstep(base) {
  const srcRoot = join(base, source)
  const expected = files(srcRoot)
  assert(expected.includes('SKILL.md'), source + '/SKILL.md')
  assert(expected.includes('features/README.md'), source + '/features/README.md')
  assertLocalLinks(srcRoot, 'SKILL.md')
  assertLocalLinks(srcRoot, 'features/README.md')
  const body = Object.fromEntries(expected.map(name => [name, read(join(srcRoot, name))]))
  for (const host of hosts) {
    const root = join(base, host, 'skills/verify-forge')
    assert.deepEqual(files(root), expected, host + '/skills/verify-forge must keep the same verify-forge files; copy the feature map with the skill')
    for (const name of expected)
      assert.equal(read(join(root, name)), body[name], host + '/skills/verify-forge/' + name + ' must match ' + source + '/' + name)
  }
}

function copyFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'verify-forge-lockstep-'))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  for (const host of hosts)
    cpSync(join(host, 'skills/verify-forge'), join(base, host, 'skills/verify-forge'), {recursive: true})
  return base
}

test('verify-forge skill and feature map stay identical on every host skill path', () => {
  assertVerifyForgeLockstep('.')
})

test('verify-forge lockstep rejects host drift, extra symlinks, and broken feature links', t => {
  const driftBase = copyFixture(t)
  writeFileSync(join(driftBase, '.claude/skills/verify-forge/features/README.md'), '# drifted\n')
  assert.throws(() => assertVerifyForgeLockstep(driftBase), /features\/README\.md must match/)

  const linkBase = copyFixture(t)
  symlinkSync('README.md', join(linkBase, '.claude/skills/verify-forge/features/extra.md'))
  assert.throws(() => assertVerifyForgeLockstep(linkBase), /symbolic link/)

  const brokenBase = copyFixture(t)
  for (const host of hosts)
    rmSync(join(brokenBase, host, 'skills/verify-forge/features/skill.bundle.md'))
  assert.throws(() => assertVerifyForgeLockstep(brokenBase), {code: 'ENOENT'})
})
