import { ForgeError, type WorkflowRun } from '../contracts.ts';
import { readState } from '../ledger/epoch-store.ts';
import { principlesFor, principlesForRun, type DeliveredPrinciples } from '../pure/principles.ts';

/** `kind` serves a change that is not recorded yet. `recovery` asks for the recovery principles in every state. */
interface Step { id?: string; kind?: WorkflowRun['change_kind']; recovery?: boolean }

const delivered = new WeakMap<Error, DeliveredPrinciples>();

export const principlesAfter = (err: unknown): DeliveredPrinciples | undefined => err instanceof Error ? delivered.get(err) : undefined;

/**
 * Runs a step that advances a change. An error that stops it carries the principles that the next attempt needs.
 * An unreadable change has no principles: the error says why.
 */
export async function advancing<T>(root: string, step: Step, work: () => T | Promise<T>): Promise<T> {
  try { return await work(); }
  catch (err) {
    const principles = needed(root, step);
    if (err instanceof Error && principles) delivered.set(err, principles);
    throw err;
  }
}

function needed(root: string, { id, kind, recovery }: Step): DeliveredPrinciples | undefined {
  const unrecorded = kind && principlesForRun({ state: 'INIT', change_kind: kind });
  if (!id) return unrecorded;
  try {
    const run = readState(root, id);
    return recovery ? principlesFor('recover') : principlesForRun(run);
  } catch (err) { return err instanceof ForgeError && err.code === 'LEDGER_NOT_FOUND' ? unrecorded : undefined; }
}
