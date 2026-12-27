import { execFileSync } from 'node:child_process'

export const APPROVALS = '.forge/approved-test-retirements.json'

export function checkDiff({root, base, head, approvals, now}) {
  const entries = Array.isArray(approvals) ? approvals : approvals.retirements
  if (!Array.isArray(entries)) throw Error('Invalid base approvals')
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
        const list = JSON.parse(execFileSync('git', ['show', head + ':' + path], {cwd: root, encoding:'utf8'}))
        if (!Array.isArray(list) || JSON.stringify(list.slice(0, entries.length)) !== JSON.stringify(entries))
          refuse('Approvals are append-only')
        review.push(path)
      }
      continue
    }
    if (/^(\.github\/|skills\/|\.agents\/|.*plugin.*json$|formal\/|tests?\/)/i.test(path)) review.push(path)
    // Protect complete assertions, negative fixtures and workflow commands, even on renames.
    if (status === 'A' || !/(^|\/)(tests?\/|[^/]+\.(test|spec)\.|package\.json$)|^\.github\/workflows\/|^formal\//i.test(path)) continue
    const valid = entries.filter(e => e.path === path && e.git_blob_sha === old &&
      e.negative_parity_verified === true && Date.parse(e.expires_at) > now &&
      [e.approved_by, e.reason, e.replacement_ref].every(v => typeof v === 'string' && v.trim()))
    if (valid.length !== 1) refuse('Protected content changed without a matching base retirement')
  }
  return {findings, review}
}
