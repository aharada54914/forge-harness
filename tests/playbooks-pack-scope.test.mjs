import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'

const forbiddenPatterns = [
  /^(?:qa|test|tests|logs?|evidence|changes|reports|benchmarks|node_modules)\//i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /\.log$/i,
  /(?:^|\/)\.DS_Store$/
]

function assertCleanPackScope(paths) {
  assert(paths.includes('LICENSE'), 'npm pack tarball must include LICENSE')
  for (const path of paths) {
    for (const pattern of forbiddenPatterns)
      assert.doesNotMatch(path, pattern, 'npm pack tarball must not bundle dev/test/log file: ' + path)
  }
}

test('Forge Playbooks npm pack excludes dev QA scripts, tests, and logs while shipping LICENSE', () => {
  const win = process.platform === 'win32'
  const out = execFileSync(win ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
    cwd: 'extensions/forge-playbooks',
    encoding: 'utf8',
    shell: win
  })
  const [pkg] = JSON.parse(out)
  const paths = pkg.files.map(entry => entry.path)
  assertCleanPackScope(paths)
})

test('pack scope check rejects qa scripts, unit tests, and log files', () => {
  for (const bad of ['qa/harness.mjs', 'qa/live.mjs', 'test/app.test.mjs', 'debug.log', '.DS_Store']) {
    assert.throws(
      () => assertCleanPackScope(['LICENSE', 'bin/forge-pb.mjs', bad]),
      /must not bundle dev\/test\/log file/
    )
  }
  assert.throws(() => assertCleanPackScope(['bin/forge-pb.mjs']), /must include LICENSE/)
})
