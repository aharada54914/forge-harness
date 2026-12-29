import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {generate, publishHostSkill, HOST_SKILL_ROOTS} from '../src/workspace.mjs'
import {draft} from '../src/skills.mjs'

function makeProject(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'api'))
  writeFileSync(join(root, 'api/a.ts'), '')
  return root
}

test('symlinked host skills directory fails preflight before writing any host skill or version pointer', t => {
  const root = makeProject(t, 'pb-symlink-host-')
  mkdirSync(join(root, '.agents/skills'), {recursive: true})
  mkdirSync(join(root, '.claude'), {recursive: true})
  symlinkSync('../.agents/skills', join(root, '.claude/skills'))

  assert.throws(() => generate(root, 'sample', {write: true}), /UNSAFE_DIRECTORY/)
  assert.equal(existsSync(join(root, '.forge-pb/skills/sample/current.json')), false)
  assert.equal(existsSync(join(root, '.cursor/skills/verify-sample/SKILL.md')), false)
})

test('symlinked features directory on a later host fails preflight before writing earlier hosts', t => {
  const root = makeProject(t, 'pb-symlink-features-')
  mkdirSync(join(root, '.github/skills/verify-sample'), {recursive: true})
  mkdirSync(join(root, 'outside-features'))
  symlinkSync('../../../outside-features', join(root, '.github/skills/verify-sample/features'))

  const {skill} = draft(root, 'sample')
  assert.throws(() => publishHostSkill(root, 'sample', skill), /UNSAFE_DIRECTORY/)
  assert.equal(existsSync(join(root, '.cursor/skills/verify-sample/SKILL.md')), false)
  assert.equal(existsSync(join(root, '.claude/skills/verify-sample/SKILL.md')), false)
  assert.equal(existsSync(join(root, '.agents/skills/verify-sample/SKILL.md')), false)
})

test('non-directory host ancestor file fails preflight without partial publication', t => {
  const root = makeProject(t, 'pb-file-ancestor-')
  writeFileSync(join(root, '.claude'), 'not a directory\n')

  assert.throws(() => generate(root, 'sample', {write: true}), /UNSAFE_DIRECTORY/)
  assert.equal(existsSync(join(root, '.forge-pb/skills/sample/current.json')), false)
  assert.equal(existsSync(join(root, '.cursor/skills/verify-sample/SKILL.md')), false)
})

test('clean host roots publish all four host skills and advance current.json', t => {
  const root = makeProject(t, 'pb-clean-publish-')
  const created = generate(root, 'sample', {write: true})
  assert.equal(created.written, true)
  assert.equal(existsSync(join(root, '.forge-pb/skills/sample/current.json')), true)
  for (const parts of HOST_SKILL_ROOTS)
    assert.equal(existsSync(join(root, ...parts, 'verify-sample/SKILL.md')), true)
})
