import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseYaml} from '../.github/workflows/scripts/yaml.ts'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function activeSteps(workflowText, jobId, label) {
  const doc = parseYaml(workflowText)
  const job = doc?.jobs?.[jobId]
  assert(job, `${label} missing job ${jobId}`)
  assert.equal(job.if, undefined, `${label} job ${jobId} must not be gated by if:`)
  assert.equal(job['continue-on-error'], undefined, `${label} job ${jobId} must not set continue-on-error`)
  const steps = job.steps ?? []
  for (const step of steps) {
    assert.equal(step?.if, undefined, `${label} job ${jobId} step must not be gated by if:`)
    assert.equal(step?.['continue-on-error'], undefined, `${label} job ${jobId} step must not set continue-on-error`)
  }
  return steps
}

function runLines(step) {
  return typeof step?.run === 'string'
    ? step.run.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    : []
}

function assertExactRunLine(steps, expectedLine, label, workdir) {
  const matched = steps.some(step =>
    (workdir === undefined || step['working-directory'] === workdir) &&
    runLines(step).includes(expectedLine)
  )
  assert(matched, `${label} missing active run line: ${expectedLine}`)
}

function assertAssuranceAligned({ci, playbooks, security, assurance}) {
  assert.match(assurance, /node --test tests\/\*\.test\.mjs \.github\/workflows\/scripts\/rerun-unassigned\.test\.mjs/)
  assert.match(assurance, /tests\/stage-v6\.mjs/)
  assert.match(assurance, /python3 tests\/recipes\.py/)
  assert.match(assurance, /tests\/cdk/)
  assert.match(assurance, /tests\/iac\.py/)
  assert.match(assurance, /Forge\.tla/)
  assert.match(assurance, /Security/)
  assert.match(assurance, /Playbooks/)

  const qaSteps = activeSteps(ci, 'quality-and-anti-tamper', 'ci.yml')
  assertExactRunLine(qaSteps, 'node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs', 'ci.yml')
  assertExactRunLine(qaSteps, 'node tests/stage-v6.mjs', 'ci.yml')
  assertExactRunLine(qaSteps, 'python3 tests/recipes.py', 'ci.yml')
  assertExactRunLine(qaSteps, 'env PATH=/usr/bin:/bin "$(command -v node)" verify.cjs', 'ci.yml', 'tests/cdk')
  assertExactRunLine(qaSteps, 'python3 tests/iac.py "$tools/bicep" "$tools/tofu"', 'ci.yml')

  const tlcSteps = activeSteps(ci, 'tlc-formal-proofs', 'ci.yml')
  const tlcRun = tlcSteps.find(step => step['working-directory'] === 'formal' && typeof step.run === 'string')
  assert(tlcRun, 'ci.yml tlc-formal-proofs missing formal run step')
  const tlcLines = runLines(tlcRun)
  const shaIdx = tlcLines.indexOf('echo "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88  $TLA2TOOLS" | sha256sum --check')
  const runIdx = tlcLines.indexOf('java -cp "$TLA2TOOLS" tlc2.TLC Forge')
  assert(shaIdx !== -1, 'ci.yml tlc-formal-proofs must verify tla2tools.jar SHA-256')
  assert(runIdx !== -1, 'ci.yml tlc-formal-proofs must run tlc2.TLC Forge')
  assert(shaIdx < runIdx, 'ci.yml tlc-formal-proofs must verify tla2tools.jar before running TLC')

  const pbSteps = activeSteps(playbooks, 'verify', 'playbooks.yml')
  assertExactRunLine(pbSteps, 'npm test', 'playbooks.yml', 'extensions/forge-playbooks')
  assertExactRunLine(pbSteps, 'node qa/harness.mjs ../../v6-consumer', 'playbooks.yml', 'extensions/forge-playbooks')
  assertExactRunLine(pbSteps, 'node qa/live.mjs "$(command -v google-chrome)"', 'playbooks.yml', 'extensions/forge-playbooks')
  assertExactRunLine(pbSteps, 'pack=$(npm pack --silent)', 'playbooks.yml', 'extensions/forge-playbooks')

  const secSteps = activeSteps(security, 'zizmor', 'security.yml')
  assert(secSteps.some(step => typeof step?.uses === 'string' && step.uses.startsWith('zizmorcore/zizmor-action@')),
    'security.yml zizmor job must run zizmorcore/zizmor-action')
}

test('CI, Playbooks, and Security workflows run the active commands docs/assurance.md claims', () => {
  assertAssuranceAligned({
    ci: read('.github/workflows/ci.yml'),
    playbooks: read('.github/workflows/playbooks.yml'),
    security: read('.github/workflows/security.yml'),
    assurance: read('docs/assurance.md')
  })
})

test('assurance lock rejects commented-out commands, || true, if: false, unverified TLC jar, and wrong TLC module', () => {
  const base = {
    ci: read('.github/workflows/ci.yml'),
    playbooks: read('.github/workflows/playbooks.yml'),
    security: read('.github/workflows/security.yml'),
    assurance: read('docs/assurance.md')
  }
  assert.throws(() => assertAssuranceAligned({...base, ci: base.ci.replace('- run: python3 tests/recipes.py', '# - run: python3 tests/recipes.py')}), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertAssuranceAligned({...base, ci: base.ci.replace('python3 tests/recipes.py', 'python3 tests/recipes.py || true')}), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertAssuranceAligned({...base, ci: base.ci.replace('runs-on: ubuntu-latest', 'runs-on: ubuntu-latest\n    if: false')}), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertAssuranceAligned({...base, ci: base.ci.replace('  $TLA2TOOLS" | sha256sum --check', '  $TLA2TOOLS"')}), {code: 'ERR_ASSERTION'})
  assert.throws(() => assertAssuranceAligned({...base, ci: base.ci.replace('tlc2.TLC Forge', 'tlc2.TLC ForgeEmpty')}), {code: 'ERR_ASSERTION'})
})
