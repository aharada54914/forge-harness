import test from 'node:test'
import assert from 'node:assert/strict'
import {lstatSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const shipped = ['skills/forge', '.agents/skills/forge', '.claude/skills/forge',
  '.cursor/skills/forge', '.github/skills/forge']

test('shipped forge skill files are Markdown with portable relative links', () => {
  for (const root of shipped) {
    for (const name of readdirSync(root, {recursive: true})) {
      const file = join(root, name)
      if (lstatSync(file).isDirectory()) continue
      assert(name.endsWith('.md'), file)
      const body = readFileSync(file, 'utf8')
      assert.doesNotMatch(body, /(?:^|[\s`"'(])(?:\/tmp\/|\/dev\/null|[A-Za-z]:\\)/, file)
      assert.doesNotMatch(body, /^#!/, file)
    }
  }
})

test('plugin manifests do not register hooks, binaries or OS launchers', () => {
  for (const path of ['plugin.json', '.cursor-plugin/plugin.json', '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json', '.antigravity-plugin/plugin.json']) {
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    for (const key of Object.keys(manifest))
      assert(!['hooks', 'bin', 'commands', 'agents'].includes(key), path + ' ' + key)
  }
})
