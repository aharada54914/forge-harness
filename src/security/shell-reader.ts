/**
 * Reads the part of the shell grammar that the hook can follow exactly. Everything else throws
 * UnreadableCommand, and the guard denies it. A form belongs here only when the shells of its dialect agree on it:
 * bash, zsh and dash for `sh`; Windows PowerShell 5.1 and PowerShell 7 for `powershell`.
 */

export type ShellDialect = 'sh' | 'powershell' | 'cmd';

export interface ShellWord {
  /** What the program receives when nothing in the word expands. */
  text: string;
  /** The spelling without its surrounding quotes. It differs from `text` only where a backslash was removed. */
  raw: string;
  quoted: boolean;
  /** An expansion, a glob or a home directory can turn this word into something else. */
  dynamic: boolean;
  /** A PowerShell parameter whose value was attached with a colon. The value is the next word. */
  joined?: boolean;
}

export interface ShellRedirect {
  op: '<' | '>' | '>>';
  target: ShellWord;
}

export interface ShellStatement {
  words: ShellWord[];
  redirects: ShellRedirect[];
  /** An unquoted comma, which PowerShell reads as a list of values. */
  list: boolean;
  /** The separator that ends the statement; empty at the end of the command. */
  next: string;
}

const SWITCH_VALUE = /:\$(?:true|false)(?![^\s;|&])/iy;

export class UnreadableCommand extends Error {}

function fail(why: string): never { throw new UnreadableCommand(why); }

// Shells disagree on which of these separate words, and a reader of the command cannot see them.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u00a0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2064\u3000\ufeff]/;
// PowerShell accepts typographic quotes and dashes in place of the ASCII ones.
const PS_SINGLE_QUOTE = /[\u2018-\u201b]/;
const PS_DOUBLE_QUOTE = /[\u201c-\u201e]/;
const PS_DASH = /[\u2013-\u2015]/;
const REDIRECT: Record<ShellDialect, RegExp> = {
  sh: /[0-9]?(>>|>\||>|<)/y,
  powershell: /[1-6*]?(>>|>)/y,
  cmd: /[0-9]?(>>|>|<)/y,
};
const NUMERIC_GLOB = /[0-9]?<[0-9]*-[0-9]*>/y;
const DUPLICATE = /&[0-9](?![^\s;|&<>])/y;

export function readShell(command: string, dialect: ShellDialect): ShellStatement[] {
  const ps = dialect === 'powershell', sh = dialect === 'sh';
  const out: ShellStatement[] = [];
  let words: ShellWord[] = [], redirects: ShellRedirect[] = [], comment: ShellWord[] = [];
  let list = false;
  let comma = false; // a PowerShell list still needs its next value
  let more = false; // a separator such as && still needs its next command
  let last: ShellWord | undefined;
  let i = 0;

  if (command.includes('$(')) fail('command substitution');

  const newline = (): number => command[i] === '\n' ? 1 : command.startsWith('\r\n', i) ? 2 : 0;
  const boundary = (c: string | undefined): boolean =>
    c === undefined || ' \t\n;|&<>'.includes(c) || ps && c === ',' || c === '\r' && newline() === 2;

  /** `$` starts an expansion unless a plain character follows it. */
  function expands(): boolean {
    const next = command[i + 1];
    if (next === '{') fail('parameter expansion');
    return next !== undefined && !/[\s"'/.,%|;&<>\])]/.test(next);
  }

  function quotedWord(): ShellWord {
    const quote = command[i++], start = i;
    let text = '', dynamic = false;
    for (; command[i] !== quote; i++) {
      const c = command[i];
      if (c === undefined) fail('unbalanced quote');
      if (ps && (quote === '"' ? PS_DOUBLE_QUOTE : PS_SINGLE_QUOTE).test(c)) fail('typographic quote');
      if (quote === '"' && c === '$' && dialect !== 'cmd' && expands()) dynamic = true;
      if (quote === '"' && c === '\\' && !ps) {
        const next = command[i + 1];
        if (next === '"' || next === '\n' || next === '\r') fail('escaped quote or line end');
        if (sh && (next === '\\' || next === '$')) { text += next; i++; continue; }
      }
      if (quote === '"' && c === '`') fail('backtick');
      if (dialect === 'cmd' && /[%^!]/.test(c)) fail('cmd expansion');
      text += c;
    }
    const raw = command.slice(start, i++);
    if (ps && raw.includes('::')) fail('PowerShell provider path');
    if (!boundary(command[i])) fail('concatenated word');
    // PowerShell cmdlets expand ~ themselves, so quotes do not protect it.
    return { text, raw, quoted: true, dynamic: dynamic || ps && text.startsWith('~') || /^%\w+%/.test(text) };
  }

  function bareWord(): ShellWord {
    const start = i;
    let text = '', dynamic = false;
    for (; !boundary(command[i]); i++) {
      const c = command[i], first = i === start;
      if ('"\'`(){}'.includes(c) || INVISIBLE.test(c)) fail('unsupported character in a word');
      if (ps && (PS_SINGLE_QUOTE.test(c) || PS_DOUBLE_QUOTE.test(c) || PS_DASH.test(c))) fail('typographic quote or dash');
      if (ps && first && (c === '@' || c === ']')) fail('splatting or a separate bracket');
      if (dialect === 'cmd' && /[%^!,=]/.test(c)) fail('cmd expansion or delimiter');
      if (sh && c === '\\') {
        const next = command[++i];
        if (next === undefined || /[\s;&|<>"']/.test(next) && next !== ' ' || INVISIBLE.test(next)) fail('escaped separator');
        text += next;
        continue;
      }
      if (c === '$' && dialect !== 'cmd') dynamic = expands() || dynamic;
      if ('*?['.includes(c) || c === '~' && (first || command[i - 1] === '=') || sh && first && c === '=') dynamic = true;
      if (c === ',') list = true;
      text += c;
      // A parameter name ends at a period or a bracket, and -Name:value is a parameter and its value.
      if (ps && '.[:'.includes(command[i + 1] ?? ' ') && /^-[\p{L}_?]/u.test(text)) {
        if (command[i + 1] !== ':') fail('value joined to a parameter');
        SWITCH_VALUE.lastIndex = i + 1;
        const value = /^-(?:confirm|force|recurse|whatif)$/i.test(text) ? SWITCH_VALUE.exec(command)?.[0] : undefined;
        if (value) { i += 1 + value.length; return { text: text + value, raw: text + value, quoted: false, dynamic, joined: true }; }
        i += 2;
        if (boundary(command[i])) fail('parameter without a value');
        return { text, raw: text, quoted: false, dynamic, joined: true };
      }
    }
    if (!sh && (text.includes('::') || text === '--%')) fail('PowerShell expression');
    return { text, raw: command.slice(start, i), quoted: false, dynamic: dynamic || /(?:^|=)%\w+%/.test(text) };
  }

  const word = (): ShellWord => last = command[i] === '"' || command[i] === "'" && dialect !== 'cmd' ? quotedWord() : bareWord();
  const skipBlanks = (): void => { while (command[i] === ' ' || command[i] === '\t') i++; };

  function redirect(op: string, length: number): void {
    const before = command[i - 1];
    NUMERIC_GLOB.lastIndex = i;
    if (sh && NUMERIC_GLOB.test(command)) fail('zsh numeric glob');
    if (ps && !boundary(before)) fail('redirection inside a word');
    if (!boundary(before) && last && !last.quoted && /^[0-9]+$/.test(last.raw)) fail('file descriptor above 9');
    i += length;
    DUPLICATE.lastIndex = i;
    if (op === '>' && DUPLICATE.test(command)) { i += 2; return; }
    // zsh reads >! and >& as operators that other shells do not have.
    if (/[!&<>(|]/.test(command[i] ?? '')) fail('unsupported redirection');
    skipBlanks();
    if (boundary(command[i]) || command[i] === '#') fail('redirection without a target');
    redirects.push({ op: op === '>|' ? '>' : op as ShellRedirect['op'], target: word() });
    if (ps && command[i] === ',') fail('list as a redirection target');
  }

  function finish(next: string): void {
    if (comma) fail('incomplete list');
    if (!words.length || words.length === 1 && ps && words[0].raw === '&' && !words[0].quoted) fail('missing command');
    out.push({ words, redirects, list, next });
    // An interactive zsh passes the comment to the command as ordinary words, so both readings are checked.
    if (comment.length) out.push({ words: [...words, ...comment], redirects, list, next });
    more = !['', ';', '\n'].includes(next);
    words = []; redirects = []; comment = []; list = false;
  }

  while (i < command.length) {
    skipBlanks();
    const c = command[i];
    if (c === undefined) break;
    const started = words.length > 0 || redirects.length > 0;
    if (newline()) {
      if (dialect === 'cmd') fail('line end in a cmd command');
      // A POSIX shell reads the carriage return as a command, which ends the chain.
      if (sh && !started && more && newline() === 2) fail('carriage return after a separator');
      if (started && !comma) finish('\n');
      i += newline();
      continue;
    }
    if (c === '#' && dialect !== 'cmd') {
      const end = command.indexOf('\n', i);
      const line = command.slice(i, end < 0 ? undefined : end).replace(/\r$/, '');
      if (comma || /["'`\\;&|<>(){}$]/.test(line) || INVISIBLE.test(line)) fail('comment with shell syntax');
      i += line.length;
      if (started) comment = line.split(/[ \t]+/).filter(Boolean).map(text => ({ text, raw: text, quoted: false, dynamic: /[*?[~]/.test(text) }));
      continue;
    }
    if (ps && c === ',') {
      if (!words.length || comma) fail('misplaced comma');
      list = comma = true;
      i++;
      continue;
    }
    REDIRECT[dialect].lastIndex = i;
    const operator = REDIRECT[dialect].exec(command);
    if (operator) {
      if (comma) fail('incomplete list');
      redirect(operator[1], operator[0].length);
      continue;
    }
    if (';|&'.includes(c)) {
      if (ps && c === '&' && !started && command[i + 1] !== '&') { // call operator
        words.push({ text: '&', raw: '&', quoted: false, dynamic: false });
        i++;
        continue;
      }
      if (dialect === 'cmd' && c === ';') fail('cmd delimiter');
      const separator = c !== ';' && command[i + 1] === c ? c + c : c;
      // bash and zsh redirect both streams with &> and continue the command after the file.
      if (separator === '&' && command[i + 1] === '>' && dialect !== 'cmd') fail('unsupported redirection');
      // bash and zsh read |& as 2>&1 |, and dash refuses it.
      const both = sh && separator === '|' && /^&[^&|;<>]/.test(command.slice(i + 1, i + 3));
      finish(separator);
      i += separator.length + (both ? 1 : 0);
      continue;
    }
    if (c === '<') fail('unsupported redirection');
    words.push(word());
    comma = false;
  }
  if (words.length || redirects.length) finish('');
  if (more) fail('missing next command');
  if (!out.length) fail('empty command');
  return out;
}

/** The statement for a program that is started directly from an argument list, without a shell. */
export function argumentStatement(argv: readonly string[]): ShellStatement {
  return { words: argv.map(text => ({ text, raw: text, quoted: true, dynamic: false })), redirects: [], list: false, next: '' };
}
