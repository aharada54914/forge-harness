// Compares the tool versions in skills/*/references with the official registries.
//   node tools/skill-versions.ts            report as JSON, change nothing
//   node tools/skill-versions.ts --write    also update the version and date cells
// Behind a proxy, set NODE_USE_ENV_PROXY=1. Exit codes: 0 every source answered, 1 a source failed, 2 bad option.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Release = { version: string; date: string };
export type Row = { file: string; tool: string; version: string; date: string | null };
export type Change = Row & { latest: Release; major: boolean };
type Kind = 'npm' | 'pypi' | 'crate' | 'go' | 'rust' | 'tag';

/** One entry for each version row: [name in the table, registry, name in the registry]. */
export const SOURCES: Record<string, readonly (readonly [string, Kind, string])[]> = {
  'forge-cloud-aws/references/verification.md': [
    ['aws-cdk-lib', 'npm', 'aws-cdk-lib'], ['cdk-nag', 'npm', 'cdk-nag'], ['cfn-lint', 'pypi', 'cfn-lint'],
    ['cfn-guard', 'tag', 'aws-cloudformation/cloudformation-guard'], ['checkov', 'pypi', 'checkov'],
  ],
  'forge-cloud-azure/references/verification.md': [
    ['Bicep CLI', 'tag', 'Azure/bicep'], ['PSRule.Rules.Azure', 'tag', 'Azure/PSRule.Rules.Azure'], ['PSRule', 'tag', 'microsoft/PSRule'],
  ],
  'forge-domain/references/verification.md': [
    ['TLA+ tools (TLC)', 'tag', 'tlaplus/tlaplus'], ['Apalache', 'tag', 'apalache-mc/apalache'], ['Lean', 'tag', 'leanprover/lean4'],
  ],
  'forge-sql/references/verification.md': [
    ['squawk', 'tag', 'sbdchd/squawk'], ['sqlfluff', 'pypi', 'sqlfluff'], ['Flyway', 'tag', 'flyway/flyway'],
    ['pgTAP', 'tag', 'theory/pgtap'], ['testcontainers (npm)', 'npm', 'testcontainers'],
  ],
  'forge-verify-go/references/tools.md': [
    ['Go toolchain', 'tag', 'golang/go'], ['gofumpt', 'go', 'mvdan.cc/gofumpt'], ['staticcheck', 'go', 'honnef.co/go/tools'],
    ['golangci-lint', 'go', 'github.com/golangci/golangci-lint/v2'], ['rapid', 'go', 'pgregory.net/rapid'],
    ['gremlins', 'go', 'github.com/go-gremlins/gremlins'], ['goleak', 'go', 'go.uber.org/goleak'], ['govulncheck', 'go', 'golang.org/x/vuln'],
  ],
  'forge-verify-python/references/tools.md': ['ruff', 'pytest', 'pytest-asyncio', 'pytest-xdist', 'pytest-randomly', 'hypothesis', 'coverage',
    'mutmut', 'cosmic-ray', 'atheris', 'crosshair-tool', 'schemathesis', 'bandit', 'semgrep', 'pip-audit', 'uv'].map(n => [n, 'pypi', n] as const),
  'forge-verify-python/references/types.md': ['mypy', 'pyright', 'basedpyright', 'ty', 'pyrefly'].map(n => [n, 'pypi', n] as const),
  'forge-verify-rust/references/tools.md': [
    ['Rust stable', 'rust', 'stable'], ['Kani', 'crate', 'kani-verifier'],
    ...['cargo-nextest', 'proptest', 'quickcheck', 'cargo-mutants', 'cargo-fuzz', 'bolero', 'loom', 'shuttle', 'cargo-llvm-cov', 'cargo-semver-checks',
      'cargo-hack', 'cargo-deny', 'cargo-audit', 'cargo-vet', 'cargo-careful', 'insta', 'cargo-machete'].map(n => [n, 'crate', n] as const),
  ],
  'forge-verify-scripts/references/pwsh.md': [
    ['pwsh', 'tag', 'PowerShell/PowerShell'], ['Pester', 'tag', 'pester/Pester'], ['PSScriptAnalyzer', 'tag', 'PowerShell/PSScriptAnalyzer'],
  ],
  'forge-verify-scripts/references/shell.md': [
    ['shellcheck', 'tag', 'koalaman/shellcheck'], ['shfmt', 'go', 'mvdan.cc/sh/v3'], ['bats-core', 'npm', 'bats'],
  ],
  'forge-verify-scripts/references/workflows.md': [['actionlint', 'go', 'github.com/rhysd/actionlint'], ['zizmor', 'pypi', 'zizmor']],
  'forge-verify-typescript/references/tools.md': [
    ['Vitest', 'npm', 'vitest'],
    ...['typescript', '@typescript/typescript6', 'typescript-eslint', 'oxlint', '@biomejs/biome', 'expect-type', 'tsd', 'c8', 'fast-check', '@fast-check/vitest',
      '@stryker-mutator/core', '@jazzer.js/core', 'publint', '@arethetypeswrong/cli', 'knip', 'npm'].map(n => [n, 'npm', n] as const),
  ],
  'forge-verify-web/references/tools.md': [
    ['Vitest browser mode', 'npm', 'vitest'],
    ...['@playwright/test', 'axe-core', '@axe-core/playwright', 'lighthouse', '@lhci/cli'].map(n => [n, 'npm', n] as const),
  ],
};

const CELL = /^(\| *)([^|]+?)( *\| *v?)(\d+\.\d+(?:\.\d+)*)((?:, | \())?(\d{4}-\d\d-\d\d)?(?=[^|\d]*[^|]*\|)/;
const NOTE = /^Version cells updated \d{4}-\d\d-\d\d;.*\n\n/m;

/** Version rows of one reference: the second column starts with a version, and the row belongs to a tool table. */
export function readRows(file: string, text: string): Row[] {
  let versions = false;
  return text.split('\n').flatMap(line => {
    if (!line.startsWith('|')) { versions = false; return []; }
    if (/^\| *(Tool|Checker) *\| *Version/.test(line)) { versions = true; return []; }
    const cell = versions ? CELL.exec(line) : null;
    return cell ? [{ file, tool: cell[2]!, version: cell[4]!, date: cell[5] ? cell[6] ?? null : null }] : [];
  });
}

export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** Highest stable version in a list of tags. Release candidates, dated builds such as 2026.12.24 and other names are ignored. */
export function newestTag(tags: string[]): { tag: string; version: string } | null {
  return tags.flatMap(tag => { const m = /^(?:v|go|flyway-)?(\d{1,3}\.\d+(?:\.\d+)*)$/.exec(tag); return m ? [{ tag, version: m[1]! }] : []; })
    .sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

export function applyChanges(text: string, changes: Change[], today: string): string {
  if (!changes.length) return text;
  const next = new Map(changes.map(c => [c.tool, c]));
  const [title, ...body] = text.split('\n').map(line => {
    const cell = CELL.exec(line), change = cell && next.get(cell[2]!);
    if (!cell || !change || cell[4] !== change.version) return line;
    const date = cell[5] && cell[6] ? cell[5] + change.latest.date : cell[5] ?? '';
    return cell[1]! + cell[2] + cell[3] + change.latest.version + date + line.slice(cell[0].length);
  });
  const note = `Version cells updated ${today}; the behaviour notes keep the read date of this file.`;
  return [title, '', note, ...(body.join('\n').replace(/^\n+/, '\n').replace(NOTE, '')).split('\n')].join('\n');
}

const day = (value: string | undefined) => {
  const date = /^\d{4}-\d\d-\d\d/.exec(value ?? '')?.[0];
  if (!date) throw new Error('the registry gave no release date');
  return date;
};
async function get(url: string): Promise<Response> {
  const response = await fetch(url, { headers: { 'user-agent': 'skill-versions' }, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${response.status} from ${url}`);
  return response;
}
// The registries return untyped JSON; each reader takes the fields it needs and release() checks the result.
const json = async (url: string) => await (await get(url)).json() as Record<string, unknown>;
const git = (args: string[], cwd?: string) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

/** Day of an annotated tag, or of the commit under a plain tag. Git holds no publication date, so a release can be a few days later. */
export function tagDate(url: string, tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-versions-'));
  try {
    git(['init', '--quiet', '--bare'], dir);
    git(['fetch', '--quiet', '--depth=1', '--filter=tree:0', url, `refs/tags/${tag}:refs/tags/${tag}`], dir);
    return day(git(['for-each-ref', '--format=%(creatordate:short)', `refs/tags/${tag}`], dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const READERS: Record<Kind, (name: string) => Promise<Release>> = {
  async npm(name) {
    const doc = await json(`https://registry.npmjs.org/${name.replace('/', '%2f')}`);
    const version = (doc['dist-tags'] as Record<string, string>)['latest']!;
    return { version, date: day((doc['time'] as Record<string, string>)[version]) };
  },
  async pypi(name) {
    const doc = await json(`https://pypi.org/pypi/${name}/json`);
    return { version: (doc['info'] as { version: string }).version, date: day((doc['urls'] as { upload_time: string }[])[0]?.upload_time) };
  },
  async crate(name) {
    const doc = await json(`https://crates.io/api/v1/crates/${name}`);
    const version = (doc['crate'] as { max_stable_version: string }).max_stable_version;
    return { version, date: day((doc['versions'] as { num: string; created_at: string }[]).find(v => v.num === version)?.created_at) };
  },
  async go(name) {
    const doc = await json(`https://proxy.golang.org/${name}/@latest`);
    return { version: String(doc['Version']).replace(/^v/, ''), date: day(String(doc['Time'])) };
  },
  async rust() {
    const toml = await (await get('https://static.rust-lang.org/dist/channel-rust-stable.toml')).text();
    return { version: /\[pkg\.rust\]\s+version = "(\d+\.\d+\.\d+)/.exec(toml)?.[1] ?? '', date: day(/^date = "([^"]+)"/m.exec(toml)?.[1]) };
  },
  async tag(name) {
    const url = `https://github.com/${name}`;
    const newest = newestTag(git(['ls-remote', '--tags', '--refs', url]).split('\n').map(line => line.split('refs/tags/')[1] ?? ''));
    if (!newest) throw new Error('no stable version tag');
    return { version: newest.version, date: tagDate(url, newest.tag) };
  },
};
async function release(kind: Kind, name: string): Promise<Release> {
  const found = await READERS[kind](name);
  if (!/^\d+\.\d+(\.\d+)*$/.test(found.version)) throw new Error(`not a stable version: ${found.version}`);
  return found;
}

export async function refresh(root: string, today: string, write: boolean, lookup = release) {
  const changes: Change[] = [], failed: { file: string; tool: string; error: string }[] = [];
  let checked = 0;
  for (const [file, sources] of Object.entries(SOURCES)) {
    const path = join(root, 'skills', file), text = readFileSync(path, 'utf8'), rows = readRows(file, text);
    const found = await Promise.all(sources.map(async ([tool, kind, name]) => {
      try {
        const row = rows.find(r => r.tool === tool);
        if (!row) throw new Error('no version row with this name');
        const latest = await lookup(kind, name);
        checked++;
        return compareVersions(latest.version, row.version) > 0
          ? [{ ...row, latest, major: latest.version.split('.')[0] !== row.version.split('.')[0] }] : [];
      } catch (error) {
        failed.push({ file, tool, error: error instanceof Error ? error.message.split('\n')[0]! : String(error) });
        return [];
      }
    }));
    const mine = found.flat();
    changes.push(...mine);
    if (write && mine.length) {
      writeFileSync(path + '.tmp', applyChanges(text, mine, today));
      renameSync(path + '.tmp', path);
    }
  }
  return { checked, changes, failed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(a => a !== '--write')) { console.error('usage: node tools/skill-versions.ts [--write]'); process.exit(2); }
  const result = await refresh(join(import.meta.dirname, '..'), new Date().toISOString().slice(0, 10), args.includes('--write'));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.failed.length ? 1 : 0;
}
