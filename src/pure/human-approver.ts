// Automated identities cannot approve their own exceptions or one-way doors.
const NON_HUMAN_APPROVER = /(?:^|[^a-z])(?:agent|claude|codex|forge|bot)(?:$|[^a-z])/i;

export function isHumanApprover(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && !NON_HUMAN_APPROVER.test(name);
}
