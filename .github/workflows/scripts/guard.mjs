import { execFileSync } from 'node:child_process'

export const APPROVALS = '.forge/approved-test-retirements.json'

function validEntry(e) {
  return e?.negative_parity_verified === true &&
    [e.path, e.approved_by, e.reason, e.replacement_ref, e.expires_at, e.git_blob_sha]
      .every(v => typeof v === 'string' && v.trim()) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(e.git_blob_sha) && Number.isFinite(Date.parse(e.expires_at))
}

export function checkDiff({root, base, head, approvals, now}) {
  const entries = Array.isArray(approvals) ? approvals : approvals?.retirements
  if (!Array.isArray(entries) || !entries.every(validEntry)) throw Error('Invalid base approvals')
  const fields = execFileSync('git', ['diff-tree', '-r', '-z', '--raw', '--no-abbrev',
    '--no-renames', base, head, '--'], {cwd: root, encoding: 'utf8'}).split('\0')
  const findings = [], review = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, old, , status] = fields[i].split(' ')
    const path = fields[i + 1]
    const refuse = detail => findings.push({code: 'CONTROL_PLANE_TAMPERING', path, detail})
    if (/^(changes\/|\.forge\/)/i.test(path)) {
      if (path !== APPROVALS || mode !== '100644') refuse('Historical evidence is frozen')
      else {
        review.push(path)
        const raw = execFileSync('git', ['show', head + ':' + path], {cwd: root, encoding:'utf8'})
        let parsed
        try { parsed = JSON.parse(raw) } catch {
          refuse('Approvals must be valid JSON')
          continue
        }
        const list = Array.isArray(parsed) ? parsed : parsed?.retirements
        if (!Array.isArray(list) || !list.every(validEntry)) {
          refuse('Invalid approval entries')
          continue
        }
        // A new list has no prior schema. Its entries cannot authorize this change.
        if (status === 'A') continue
        // Remove only the new suffix before comparing the entire document, including metadata.
        list.splice(entries.length)
        if (JSON.stringify(parsed) !== JSON.stringify(approvals)) refuse('Approvals are append-only')
      }
      continue
    }
    const playbookQA = /^extensions\/forge-playbooks\/qa\//i.test(path)
    if (path === '.mutations' || playbookQA || /^(\.github\/|skills\/|\.agents\/|.*plugin.*json$|formal\/|tests?\/)/i.test(path)) review.push(path)
    // Protect complete assertions, negative fixtures and workflow commands, even on renames.
    if (status === 'A' || (path !== '.mutations' && !playbookQA && !/(^|\/)(tests?\/|[^/]+\.(test|spec)\.|package\.json$)|^\.github\/workflows\/|^formal\//i.test(path))) continue
    const valid = entries.filter(e => e.path === path && e.git_blob_sha === old &&
      Date.parse(e.expires_at) > now)
    if (valid.length !== 1) refuse('Protected content changed without a matching base retirement')
  }
  return {findings, review}
}
