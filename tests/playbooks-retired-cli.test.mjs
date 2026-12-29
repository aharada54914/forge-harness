import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const retired = /\bforge (?:init|doctor|plan|verify|verify-skill|gate-calibration|change|manifest|cloud|gate|compare|overdrive|unblock|measure|prove-findings)\b/

function markdown(root) {
  return readdirSync(root, {recursive: true})
    .filter(name => name.endsWith('.md'))
    .map(name => join(root, name).replaceAll('\\', '/'))
}

test('current Playbooks docs do not present retired v6 CLI commands', () => {
  const files = [
    'extensions/forge-playbooks/ARENA.md',
    'extensions/forge-playbooks/README.md',
    'extensions/forge-playbooks/SKILL-GENERATION.md',
    ...markdown('extensions/forge-playbooks/playbooks'),
    ...markdown('extensions/forge-playbooks/skills')
  ]
  for (const file of files)
    assert.doesNotMatch(read(file), retired, file + ' must not present a retired v6 CLI command as a current step')
})
