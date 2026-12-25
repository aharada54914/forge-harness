import * as fs from 'node:fs';
import type { ShellDialect, ShellWord } from './shell-reader.ts';

/** Read-only commands with an option that deletes, writes a file or runs a program. */
export const OPTION_EFFECT_HEADS: ReadonlySet<string> = new Set(['git', 'find', 'rg', 'tree']);

/** None of the options of these subcommands writes a file or runs a program. */
const PLAIN_GIT: ReadonlySet<string> = new Set(['rev-parse', 'status', 'ls-files', 'ls-tree', 'check-ignore', 'merge-base']);

type Grammar = { flag: RegExp; value: RegExp };
const NEVER = /(?!)/;
// Only options whose meaning is certain. After any other option, the next word can be its value or an option of its own.
const FIND: Grammar = {
  flag: /^(?:-(?:print0?|empty|not|a|and|o|or|depth|mount|xdev|follow|prune|quit|ls|true|false|readable|writable|executable|daystart|[HLPEXs])|[!()])$/,
  value: /^-(?:i?(?:name|path|wholename|lname|regex)|[ac]?newer|x?type|maxdepth|mindepth|[acm](?:time|min)|size|perm|user|group|uid|gid|fstype|samefile|inum|links|regextype)$/,
};
const RG: Grammar = {
  flag: /^(?:-[abcFHhIiLlNnoPpqSsUuVvwx0]+|--(?:hidden|files|no-ignore|multiline|json|ignore-case|fixed-strings|files-with-matches|line-number|word-regexp|count|stats|no-heading|vimgrep|smart-case))$/,
  value: /^(?:-[egtTABCmdfjMrE]|--(?:regexp|glob|iglob|type|type-not|max-count|max-depth|file|replace|sort|sortr|context))$/,
};
const TREE: Grammar = { flag: /^-[adfhpsCD]+$/, value: /^-[LIP]$/ };
const GIT_FLAG = /^(?:-[pwqszia]|-\d+|--(?:stat|cached|staged|name-only|name-status|numstat|shortstat|summary|oneline|check|follow|graph|decorate|reverse|merges|no-merges|patch|no-patch|quiet|no-color|first-parent|all|no-ext-diff|word-diff))$/;
const GIT: Readonly<Record<string, Grammar>> = {
  grep: { flag: /^-[nilFEwIchHqvoaP]+$/, value: /^-[efABCm]$/ },
  log: { flag: GIT_FLAG, value: /^-[SGn]$/ },
  show: { flag: GIT_FLAG, value: /^-[SG]$/ },
  diff: { flag: GIT_FLAG, value: /^-[SG]$/ },
};

function grammar(head: string, words: readonly ShellWord[]): Grammar {
  if (head === 'find') return FIND;
  if (head === 'rg') return RG;
  return head === 'tree' ? TREE : GIT[words[1]?.text] ?? { flag: NEVER, value: NEVER };
}

type Place = { shell: ShellDialect; cwd: string; first: boolean };

/** Quotes keep an expansion in one word, except for $@, an array and the zsh form $=name. Windows PowerShell also splits at a quote in the value. */
const staysOneWord = (word: ShellWord, shell: ShellDialect): boolean =>
  word.quoted && shell === 'sh' && !/\$[@=~^]|\$\w+\[/.test(word.text);

function canBecomeOption(word: ShellWord, head: string, place: Place): boolean {
  if (!word.dynamic) return false;
  if (/[$%]/.test(word.text)) {
    if (!staysOneWord(word, place.shell)) return true;
    // The options of find are exact names without a slash.
    return /^[-$%]/.test(word.text) && !(head === 'find' && word.text.includes('/'));
  }
  if (/^[-=]/.test(word.text) || /^~/.test(word.text) && !word.text.startsWith('~/')) return true;
  // An earlier statement can create a file whose name is an option, and the guard cannot see that file yet.
  return /^[*?[]/.test(word.text) && (!place.first || fs.readdirSync(place.cwd).some(name => name.startsWith('-')));
}

/**
 * The first word that the shell can turn into an option of a read-only command.
 * `words` starts at the command name. `place.first` says that no other statement runs before this one.
 */
export function expandedOption(words: readonly ShellWord[], head: string, place: Place): ShellWord | undefined {
  if (!OPTION_EFFECT_HEADS.has(head) || head === 'git' && PLAIN_GIT.has(words[1]?.text)) return undefined;
  const { flag, value } = grammar(head, words);
  let certain = true; // whether this word starts a new argument, and is not the value of the option before it
  for (let i = 1; i < words.length; i++) {
    const { text, dynamic } = words[i];
    // Windows PowerShell drops an empty argument, so it is not the value of the option before it.
    if (text === '' && place.shell !== 'sh') continue;
    if (certain && head !== 'find' && (text === '--' || head === 'git' && text === '--end-of-options')) return undefined;
    if (canBecomeOption(words[i], head, place)) return words[i];
    if (!text.startsWith('-')) { certain = true; continue; }
    if (certain && value.test(text)) {
      const next = words[++i];
      if (!next) return undefined;
      if (next.dynamic && !staysOneWord(next, place.shell) && canBecomeOption(next, head, place)) return next;
      // Without a match, some shells remove an unquoted glob, and the option takes the word after it.
      certain = (!next.dynamic || next.quoted) && (next.text !== '' || place.shell === 'sh');
      continue;
    }
    certain = !dynamic && certain && (flag.test(text) || head !== 'find' && /^--[a-z-]+=/.test(text));
  }
  return undefined;
}
