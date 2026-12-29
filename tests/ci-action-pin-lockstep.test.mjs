import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const pinned = ['actions/checkout', 'actions/setup-node']

function assertActionPins(base) {
  const wfDir = join(base, '.github/workflows')
  const found = Object.fromEntries(pinned.map(name => [name, []]))
  for (const file of readdirSync(wfDir).filter(name => /\.ya?ml$/i.test(name)).sort()) {
    const rel = join('.github/workflows', file).replaceAll('\\', '/')
    const doc = parseYaml(read(join(wfDir, file)))
    for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        if (typeof step?.uses !== 'string') continue
        const at = step.uses.indexOf('@')
        const action = (at === -1 ? step.uses : step.uses.slice(0, at)).toLowerCase()
        if (!Object.hasOwn(found, action)) continue
        const loc = `${rel} (${jobId}) ${action}`
        assert(at !== -1, loc + ' must pin a 40-hex commit SHA')
        const ref = step.uses.slice(at + 1)
        assert.match(ref, /^[0-9a-f]{40}$/, loc + ' must pin a lowercase 40-hex commit SHA, got ' + ref)
        found[action].push([loc, ref])
      }
    }
  }
  for (const name of pinned) {
    assert(found[name].length >= 1, name + ' pin missing')
    const expected = found[name][0][1]
    for (const [loc, sha] of found[name])
      assert.equal(sha, expected, loc + ' must stay on ' + expected)
  }
}

function copyFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'ci-action-pins-'))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  cpSync('.github/workflows', join(base, '.github/workflows'), {
    recursive: true,
    filter: src => src === '.github/workflows' || /\.ya?ml$/i.test(src)
  })
  return base
}

test('checkout and setup-node stay on one SHA across workflows', () => {
  assertActionPins('.')
})

test('action SHA lockstep rejects tags, quoted drifted SHAs, malformed SHAs, and ignores comments', t => {
  const tagged = copyFixture(t)
  const sec = join(tagged, '.github/workflows/security.yml')
  writeFileSync(sec, read(sec).replace(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v4'))
  assert.throws(() => assertActionPins(tagged), /40-hex commit SHA/)

  const quotedDrift = copyFixture(t)
  const sec2 = join(quotedDrift, '.github/workflows/security.yml')
  writeFileSync(sec2, read(sec2).replace(/uses: actions\/checkout@[0-9a-f]{40}/, 'uses: "actions/checkout@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'))
  assert.throws(() => assertActionPins(quotedDrift), /must stay on/)

  const extraHex = copyFixture(t)
  const sec3 = join(extraHex, '.github/workflows/security.yml')
  writeFileSync(sec3, read(sec3).replace(/(actions\/checkout@[0-9a-f]{40})/, '$1ff'))
  assert.throws(() => assertActionPins(extraHex), /40-hex commit SHA/)

  const commented = copyFixture(t)
  const secOk = join(commented, '.github/workflows/security.yml')
  writeFileSync(secOk, '# uses: actions/checkout@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' + read(secOk))
  assertActionPins(commented)
})
