export type ModelFamily = 'anthropic' | 'openai' | 'google';

/** Maps a model identifier to its vendor family; unknown identifiers prove no independence. */
export function modelFamily(name: unknown): ModelFamily | undefined {
  if (typeof name !== 'string') return undefined;
  if (/claude|anthropic|sonnet|opus|haiku|fable/i.test(name)) return 'anthropic';
  if (/openai|codex|gpt|^o[134](?:$|-)/i.test(name)) return 'openai';
  if (/gemini|google/i.test(name)) return 'google';
  return undefined;
}
