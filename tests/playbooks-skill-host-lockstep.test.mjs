import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const plugin = 'extensions/forge-playbooks/skills/forge-playbooks/SKILL.md'
const hosts = ['.agents', '.claude', '.cursor', '.github']

function hostBody(text) {
  return text.replaceAll('](../../../extensions/forge-playbooks/', '](../../')
}

test('Playbooks plugin skill matches every host copy after rewriting relative links', () => {
  const expected = read(plugin)
  for (const host of hosts) {
    const path = host + '/skills/forge-playbooks/SKILL.md'
    assert.equal(hostBody(read(path)), expected,
      path + ' must match ' + plugin + ' after rewriting host links to plugin-relative paths')
  }
})
