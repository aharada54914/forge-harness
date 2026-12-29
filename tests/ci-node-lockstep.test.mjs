import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const json = file => JSON.parse(read(file))

function assertNodeLockstep(base) {
  const wfDir = join(base, '.github/workflows')
  const pins = []
  for (const name of readdirSync(wfDir).filter(file => /\.ya?ml$/i.test(file)).sort()) {
    const rel = join('.github/workflows', name).replaceAll('\\', '/')
    const doc = parseYaml(read(join(wfDir, name)))
    for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        if (typeof step?.uses !== 'string') continue
        const action = step.uses.split('@')[0].toLowerCase()
        if (action !== 'actions/setup-node') continue
        const loc = `${rel} (${jobId})`
        assert.equal(step.with?.['node-version-file'], undefined, loc + ' must pin node-version instead of node-version-file')
        const version = step.with?.['node-version']
        assert.equal(typeof version, 'string', loc + ' node-version must be a quoted x.y.z string')
        assert.match(version, /^\d+\.\d+\.\d+$/, loc + ' node-version must be an exact x.y.z pin')
        pins.push([loc, version])
      }
    }
  }
  assert(pins.length >= 1, 'expected at least one actions/setup-node pin in CI workflows')
  const expected = pins[0][1]
  for (const [loc, version] of pins)
    assert.equal(version, expected, loc + ' node-version must match ' + expected)

  const pkg = json(join(base, 'extensions/forge-playbooks/package.json'))
  const lock = json(join(base, 'extensions/forge-playbooks/package-lock.json'))
  const engine = pkg?.engines?.node
  const lockEngine = lock?.packages?.['']?.engines?.node
  assert.equal(engine, '>=' + expected, 'extensions/forge-playbooks/package.json engines.node must be >=' + expected)
  assert.equal(lockEngine, engine, 'extensions/forge-playbooks/package-lock.json engines.node must match package.json')
}

function copyFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'ci-node-lockstep-'))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  cpSync('.github/workflows', join(base, '.github/workflows'), {
    recursive: true,
    filter: src => src === '.github/workflows' || /\.ya?ml$/i.test(src)
  })
  for (const file of ['extensions/forge-playbooks/package.json', 'extensions/forge-playbooks/package-lock.json']) {
    mkdirSync(join(base, dirname(file)), {recursive: true})
    writeFileSync(join(base, file), readFileSync(file))
  }
  return base
}

test('CI workflows and Playbooks engines share one Node pin', () => {
  assertNodeLockstep('.')
})

test('CI Node lockstep catches unquoted, commented-spoofed, file-based, and .yaml pins while ignoring comments', t => {
  const unquoted = copyFixture(t)
  writeFileSync(join(unquoted, '.github/workflows/extra.yaml'), [
    'name: Extra',
    'on: push',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
    '        with:',
    '          node-version: 22',
    ''
  ].join('\n'))
  assert.throws(() => assertNodeLockstep(unquoted), /extra\.yaml/)

  const spoofed = copyFixture(t)
  const ci = join(spoofed, '.github/workflows/ci.yml')
  writeFileSync(ci, read(ci).replace(/node-version: "[^"]+"/, 'node-version: 22.0.0 # node-version: "24.22.3"'))
  assert.throws(() => assertNodeLockstep(spoofed), /ci\.yml/)

  const versionFile = copyFixture(t)
  writeFileSync(join(versionFile, '.github/workflows/file.yml'), [
    'name: File',
    'on: push',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
    '        with:',
    '          node-version-file: .nvmrc',
    ''
  ].join('\n'))
  assert.throws(() => assertNodeLockstep(versionFile), /node-version-file/)

  const commented = copyFixture(t)
  const ciOk = join(commented, '.github/workflows/ci.yml')
  writeFileSync(ciOk, '# node-version: "20.0.0"\n' + read(ciOk))
  assertNodeLockstep(commented)
})
