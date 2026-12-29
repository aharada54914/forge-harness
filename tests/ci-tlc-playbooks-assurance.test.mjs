import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function runLines(step) {
  return typeof step?.run === 'string'
    ? step.run.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    : []
}

function assertTlcPlaybooksAssurance(workflowText, assuranceText) {
  assert.match(assuranceText, /PlaybooksPublish\.tla/)
  assert.match(assuranceText, /PlaybooksPublishBroken\.tla/)

  const doc = parseYaml(workflowText)
  const job = doc?.jobs?.['tlc-playbooks-publish']
  assert(job, 'tlc-playbooks-publish.yml missing job tlc-playbooks-publish')
  assert.equal(job.if, undefined, 'tlc-playbooks-publish job must not be gated by if:')
  assert.equal(job['continue-on-error'], undefined, 'tlc-playbooks-publish job must not set continue-on-error')

  const steps = job.steps ?? []
  for (const step of steps) {
    assert.equal(step?.if, undefined, 'tlc-playbooks-publish step must not be gated by if:')
    assert.equal(step?.['continue-on-error'], undefined, 'tlc-playbooks-publish step must not set continue-on-error')
  }

  const tlcStep = steps.find(step => step['working-directory'] === 'formal' && typeof step.run === 'string')
  assert(tlcStep, 'tlc-playbooks-publish.yml missing formal run step')
  const lines = runLines(tlcStep)
  const shaIdx = lines.indexOf('echo "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88  $TLA2TOOLS" | sha256sum --check')
  const goodIdx = lines.indexOf('java -cp "$TLA2TOOLS" tlc2.TLC PlaybooksPublish')
  const brokenIdx = lines.indexOf('out=$(java -cp "$TLA2TOOLS" tlc2.TLC PlaybooksPublishBroken 2>&1)')
  const codeIdx = lines.indexOf('test "$code" -eq 12')
  const grepIdx = lines.indexOf("grep -qF 'Invariant NoHalfPublish is violated' <<<\"$out\"")

  assert(shaIdx !== -1, 'tlc-playbooks-publish.yml must verify tla2tools.jar SHA-256')
  assert(goodIdx !== -1, 'tlc-playbooks-publish.yml must run tlc2.TLC PlaybooksPublish')
  assert(brokenIdx !== -1, 'tlc-playbooks-publish.yml must run tlc2.TLC PlaybooksPublishBroken')
  assert(codeIdx !== -1, 'tlc-playbooks-publish.yml must check exit code 12 for PlaybooksPublishBroken')
  assert(grepIdx !== -1, 'tlc-playbooks-publish.yml must check Invariant NoHalfPublish is violated')
  assert(shaIdx < goodIdx && goodIdx < brokenIdx && brokenIdx < codeIdx && codeIdx < grepIdx,
    'tlc-playbooks-publish.yml must verify jar, check PlaybooksPublish, then verify Broken exit 12 and violation name')
}

test('tlc-playbooks-publish workflow runs the active positive and negative TLC checks claimed by docs/assurance.md', () => {
  assertTlcPlaybooksAssurance(
    read('.github/workflows/tlc-playbooks-publish.yml'),
    read('docs/assurance.md')
  )
})

test('TLC Playbooks assurance lock rejects missing Broken replay, wrong exit check, if: false, and missing SHA verification', () => {
  const wf = read('.github/workflows/tlc-playbooks-publish.yml')
  const assurance = read('docs/assurance.md')

  assert.throws(() => assertTlcPlaybooksAssurance(wf.replace('test "$code" -eq 12', 'test "$code" -ne 0'), assurance), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertTlcPlaybooksAssurance(wf.replace("grep -qF 'Invariant NoHalfPublish is violated' <<<\"$out\"", 'true'), assurance), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertTlcPlaybooksAssurance(wf.replace('runs-on: ubuntu-latest', 'runs-on: ubuntu-latest\n    if: false'), assurance), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertTlcPlaybooksAssurance(wf.replace('  $TLA2TOOLS" | sha256sum --check', '  $TLA2TOOLS"'), assurance), {code: 'ERR_ASSERTION'})
})
