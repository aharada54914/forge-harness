import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { HOSTS, ALLOW_CASES, WARNING_CASES, encodePolicyCase, parseHostDecision } from '../../../tests/adversarial/cases.ts';

for (const host of HOSTS) {
  for (const sample of [ALLOW_CASES[0], WARNING_CASES[0]]) {
    const command = "$PSModuleAutoLoadingPreference = 'None'; $global:LASTEXITCODE = 2; & node '.forge/hooks/entry.mjs' --host " + host + " --cwd .; exit $LASTEXITCODE";
    const result = spawnSync(process.argv[2], ['-NoProfile', '-NonInteractive', '-Command', command], {
      input: encodePolicyCase(host, sample), encoding: 'utf8', timeout: 30000,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    const allowed = sample.code === 'ALLOW';
    assert.equal(parseHostDecision(host, result.status, result.stdout), 'allow', host);
    assert.equal(result.stderr, allowed ? '' : 'forge warning: ' + sample.code + '\n', host);
  }
}
