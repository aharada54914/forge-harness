import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const plugin = 'extensions/forge-playbooks/skills/forge-playbooks/SKILL.md'
const hosts = ['.agents', '.claude', '.cursor', '.github']

function expectedHostBody(pluginText) {
  return pluginText
    .replace(/\]\(\.\.\/\.\.\/(?!\.\.\/)/g, '](../../../extensions/forge-playbooks/')
    .replace(/^(\[[^\]]+\]:[ \t]+)\.\.\/\.\.\/(?!\.\.\/)/gm, '$1../../../extensions/forge-playbooks/')
}

function assertPlaybooksHostLockstep(base) {
  const expected = expectedHostBody(read(join(base, plugin)))
  for (const host of hosts) {
    const rel = host + '/skills/forge-playbooks/SKILL.md'
    const full = join(base, rel)
    const actual = read(full)
    assert.equal(actual, expected,
      rel + ' must match ' + plugin + ' with plugin-relative links rewritten to ../../../extensions/forge-playbooks/')
    assert.doesNotMatch(actual, /\]\(\.\.\/\.\.\/(?!\.\.\/)/, rel + ' must not keep unrewritten plugin-relative links')
    for (const match of actual.matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
      const target = resolve(dirname(full), match[1])
      assert(existsSync(target), rel + ' broken relative link: ' + match[1])
    }
  }
}

function copyFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'playbooks-skill-lockstep-'))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  cpSync('extensions/forge-playbooks', join(base, 'extensions/forge-playbooks'), {
    recursive: true,
    filter: src => !src.includes('node_modules')
  })
  for (const host of hosts) {
    const dst = join(base, host, 'skills/forge-playbooks')
    mkdirSync(dst, {recursive: true})
    writeFileSync(join(dst, 'SKILL.md'), readFileSync(join(host, 'skills/forge-playbooks/SKILL.md')))
  }
  return base
}

test('Playbooks plugin skill matches every host copy after rewriting relative links', () => {
  assertPlaybooksHostLockstep('.')
})

test('Playbooks host lockstep rejects unrewritten plugin-relative links even when all hosts share the bug', t => {
  const base = copyFixture(t)
  for (const host of hosts) {
    const file = join(base, host, 'skills/forge-playbooks/SKILL.md')
    writeFileSync(file, read(file).replace('](../../../extensions/forge-playbooks/ARENA.md)', '](../../ARENA.md)'))
  }
  assert.throws(() => assertPlaybooksHostLockstep(base), /must match/)
})
