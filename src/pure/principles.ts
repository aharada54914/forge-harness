import type { WorkflowRun } from '../contracts.ts';
import type { workflows } from './route.ts';

type Workflow = typeof workflows[number];
interface Principle {
  name: string;
  rule: string;
  detail: string;
  for: readonly Workflow[];
}

const code = ['bugfix', 'hotfix', 'feature', 'refactor', 'deprecation', 'perf'] as const;

/** AGENTS.md states each rule. The commands that start work return the rule with its detail. */
export const PRINCIPLES: readonly Principle[] = [
  { name: 'prove-it-works', for: [...code, 'docs', 'land', 'recover'],
    rule: 'Check the real result before you say that it works.',
    detail: 'Run the real command, page or query, and read the value and the exit code. A clean compile, a cached result, a file date or your own earlier report is not evidence. When a check fails, quote the difference that you predicted. Any other failure proves nothing yet: find out whether the code, the check or the environment caused it.' },
  { name: 'smallest-change', for: [...code, 'docs', 'recover'],
    rule: 'Make the smallest change that meets the goal, and remove before you add.',
    detail: 'First delete what nothing depends on any more. When callers or data still depend on it, move them before you delete it. Add no option, layer, validator or fallback that the request does not need. Put each decision in one place.' },
  { name: 'test-behaviour', for: code,
    rule: 'Test what a user of the code can observe.',
    detail: 'Call the public interface with a concrete input, and take the expected value from the requirement, not from the code. The test must fail when the behaviour breaks and pass when only the internals change. Pair a check that something never happens with a case where it does.' },
  { name: 'verifiable-steps', for: code,
    rule: 'Work in small steps and check each one before the next.',
    detail: 'Write the check before the change. For new or repaired behaviour it must fail first. To keep behaviour, it must pass before and after, and fail on a planted fault. In a sweep or a migration, change one unit, run its check, then continue.' },
  { name: 'fix-root-causes', for: ['bugfix', 'hotfix', 'land', 'recover'],
    rule: 'Fix the first wrong step, not the place where the symptom appears.',
    detail: 'Reproduce the failure, then ask why until you reach the decision, setting or environment that caused it. When the cause is outside your change, report it instead of working around it. A guard, retry, clamp or swallowed error is a fix only when the state that it handles is legitimate. Then search for the same fault in other places.' },
  { name: 'test-the-assumption', for: ['bugfix', 'recover'],
    rule: 'After two failed fixes, test what both of them assumed.',
    detail: 'Write the shared assumption as one sentence. Make an observation that would come out differently if it were false. Do not write the next fix before you have that result.' },
  { name: 'model-the-domain', for: ['feature', 'refactor'],
    rule: 'Put the rules in the data structure, not in scattered conditions.',
    detail: 'Use a type, table or state machine in which a wrong state cannot be written. One more branch in a growing chain, or a second flag that must agree with the first, means that this structure is missing. Keep simple code when the shape is already clear.' },
  { name: 'guard-the-boundary', for: ['feature', 'refactor'],
    rule: 'Validate data where it enters, and trust it inside.',
    detail: 'Parse arguments, files, environment variables and network responses once, at the edge, into a typed value. Keep decisions in pure functions, and keep side effects in the thin code that calls them.' },
  { name: 'safe-to-repeat', for: ['hotfix', 'feature', 'deprecation'],
    rule: 'Make every step that changes state safe to run twice.',
    detail: 'Read the current state and apply only the difference. Publish a file in one atomic step, so that no reader sees half of it. A run that stops at any point must leave something that the next run can recognise and finish.' },
  { name: 'migrate-then-delete', for: ['refactor', 'deprecation'],
    rule: 'Move every caller, then delete the old path.',
    detail: 'Find all callers, including scripts, configuration and documents. Keep an old interface only when someone outside the project still uses it, and say who.' },
  { name: 'explain-the-number', for: ['refactor', 'perf'],
    rule: 'Find what limits a number before you report it.',
    detail: 'This applies when a measured number supports a decision or a claim. Before the run, write which result would change the decision. Report the number of runs, the spread and the limit that a profile shows. Rule out cached, skipped and failed work.' },
];

export const principlesFor = (workflow: Workflow) => PRINCIPLES
  .filter(p => p.for.includes(workflow))
  .map(({ name, rule, detail }) => ({ name, text: rule + ' ' + detail }));

export type DeliveredPrinciples = ReturnType<typeof principlesFor>;

/** The next step of a recorded change decides: recovery after two failures of one gate, then landing, then its kind. */
export function principlesForRun(run: Pick<WorkflowRun, 'state' | 'change_kind' | 'consecutive_same_gate_failures'>): DeliveredPrinciples {
  if (run.state === 'DELIVERED' || run.state === 'RECONCILED') return [];
  if ((run.consecutive_same_gate_failures ?? 0) >= 2) return principlesFor('recover');
  if (run.state === 'READY_TO_SHIP') return principlesFor('land');
  return principlesFor(run.change_kind === 'spec-amendment' ? 'docs' : run.change_kind);
}
