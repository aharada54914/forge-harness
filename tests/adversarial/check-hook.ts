import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';
import { checkedAdvisoryHook } from '../../src/verification/hook-oracle.ts';

export function checkedHook(input: string, options: NonNullable<Parameters<typeof evaluatePreToolHook>[1]>) {
  const result = evaluatePreToolHook(input, options);
  return checkedAdvisoryHook(result, options.forceHost ?? result.detectedHost);
}
