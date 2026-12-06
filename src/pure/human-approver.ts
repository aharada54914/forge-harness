// Automated identities cannot approve their own exceptions or one-way doors.
const NON_HUMAN_APPROVER = /(?:^|[^a-z])(?:agent|claude|codex|forge|bot)(?:$|[^a-z])/i;

export function isHumanApprover(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && !NON_HUMAN_APPROVER.test(name);
}

/** GitHub review actors are user logins; team ownership must come from the verified review. */
export function githubApprover(name: unknown): string | null {
  if (!isHumanApprover(name) || !/^@?[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(name)) return null;
  return '@' + name.replace(/^@/, '').toLowerCase();
}
