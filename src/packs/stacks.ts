import { readdirSync, readFileSync, statSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { ForgeError } from '../contracts.ts';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';
import { safeRepoOutputPath } from './support.ts';

type StackId = 'ts-biome-oxlint' | 'python-ruff' | 'go-golangci' | 'rust-clippy' | 'web-ui';

interface FileCommand {
  bin: string;
  args: (file: string) => string[];
}

export interface StackPack {
  id: StackId;
  title: string;
  extensions: string[];
  formatters: FileCommand[];
  linters: (FileCommand & { jsonOutput: boolean })[];
  typecheck?: { bin: string; args: string[] };
  protectedConfigs: string[];
  antiPatterns: string[];
  detectFiles: string[];
}

const biomeFormat: FileCommand = { bin: 'biome', args: file => ['format', '--write', file] };
const biomeLint = { bin: 'biome', args: (file: string) => ['lint', '--reporter=json', file], jsonOutput: true };
const biomeConfigs = ['biome.json', 'biome.jsonc'];
const ruffConfigs = ['pyproject.toml', 'ruff.toml', '.ruff.toml'];
const goConfigs = ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'];
const rustConfigs = ['Cargo.toml', 'rustfmt.toml', '.rustfmt.toml', 'clippy.toml', '.clippy.toml'];

export const STACK_PACKS: Record<StackId, StackPack> = {
  'ts-biome-oxlint': {
    id: 'ts-biome-oxlint', title: 'TypeScript and JavaScript', extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    formatters: [biomeFormat, { bin: 'oxlint', args: file => ['--fix', file] }],
    linters: [{ bin: 'oxlint', args: file => ['--format', 'json', file], jsonOutput: true }, biomeLint],
    typecheck: { bin: 'tsc', args: ['--noEmit'] },
    protectedConfigs: [...biomeConfigs, 'oxlint.json', '.oxlintrc.json', 'eslint.config.*', '.eslintrc*', 'tsconfig.json'],
    antiPatterns: ['no-explicit-any'], detectFiles: ['package.json', 'tsconfig.json', ...biomeConfigs, '.oxlintrc.json', 'oxlint.json'],
  },
  'python-ruff': {
    id: 'python-ruff', title: 'Python', extensions: ['.py', '.pyi'],
    formatters: [{ bin: 'ruff', args: file => ['format', file] }, { bin: 'ruff', args: file => ['check', '--fix', file] }],
    linters: [{ bin: 'ruff', args: file => ['check', '--output-format=json', file], jsonOutput: true }],
    protectedConfigs: ruffConfigs, antiPatterns: ['blanket-noqa'], detectFiles: [...ruffConfigs, 'requirements.txt', 'setup.py'],
  },
  'go-golangci': {
    id: 'go-golangci', title: 'Go', extensions: ['.go'],
    formatters: [{ bin: 'gofumpt', args: file => ['-w', file] }],
    linters: [{ bin: 'golangci-lint', args: file => ['run', '--output.json.path=stdout', file], jsonOutput: true }],
    protectedConfigs: goConfigs, antiPatterns: ['unqualified-nolint'], detectFiles: ['go.mod', 'go.work', ...goConfigs],
  },
  'rust-clippy': {
    id: 'rust-clippy', title: 'Rust', extensions: ['.rs'],
    formatters: [{ bin: 'rustfmt', args: file => [file] }],
    linters: [{ bin: 'cargo', args: () => ['clippy', '--message-format=json'], jsonOutput: true }],
    typecheck: { bin: 'cargo', args: ['check'] },
    protectedConfigs: rustConfigs, antiPatterns: ['allow-attributes-deny'], detectFiles: rustConfigs,
  },
  'web-ui': {
    id: 'web-ui', title: 'Web UI', extensions: ['.html', '.css', '.tsx', '.jsx'],
    formatters: [biomeFormat], linters: [biomeLint],
    protectedConfigs: [...biomeConfigs, 'playwright.config.*'], antiPatterns: ['no-skipped-ui-tests'],
    detectFiles: ['index.html', 'playwright.config.*', 'vite.config.*', 'next.config.*'],
  },
};

export const BASE_PROTECTED_CONFIGS = [...new Set([...STACK_PACKS['ts-biome-oxlint'].protectedConfigs,
  ...ruffConfigs, ...goConfigs, ...rustConfigs, '.prettierrc*', '.swiftlint.yml', '.pre-commit-config.yaml'])];

interface ConfigFile {
  schema?: 'forge-config/v1';
  stacks?: StackId[];
  adrRulesDir?: string;
  protectedConfigs?: string[];
  plankton?: {
    enabled?: boolean; autoFormat?: boolean; maxDiagnostics?: number; subprocessFix?: boolean;
    maxCommentRatio?: number; blockExplicitAny?: boolean; blockNoVerify?: boolean;
  };
  hygiene?: { maxPointerDocLines?: number; pointerDocs?: string[] };
}

export function detectStacks(files: string[]): StackId[] {
  return Object.values(STACK_PACKS).filter(pack =>
    pack.detectFiles.some(pattern => files.some(file => matchesGlob(file.toLowerCase(), pattern.toLowerCase())))).map(pack => pack.id);
}

export function loadProjectStackConfig(root: string, harnessRoot: string) {
  const file = safeRepoOutputPath(root, 'forge.config.json');
  if (!file) throw new ForgeError('INVALID_CONFIG', 2, 'forge.config.json must be a project file');
  const configured = statSync(file, { throwIfNoEntry: false });
  let config: ConfigFile = {};
  if (configured) {
    if (!configured.isFile() || configured.nlink !== 1) throw new ForgeError('INVALID_CONFIG', 2, 'forge.config.json must be a regular, singly linked file');
    let input: unknown;
    try { input = JSON.parse(readFileSync(file, 'utf8')); }
    catch { throw new ForgeError('INVALID_CONFIG', 2, 'Cannot read forge.config.json as JSON'); }
    const validation = validateAgainstSchemaFile('forge-config.schema.json', input, harnessRoot);
    if (!validation.valid) throw new ForgeError('INVALID_CONFIG', 2, validation.errors.join('; '));
    config = input as ConfigFile;
  }
  const detect = (): StackId[] => {
    const files = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile());
    return detectStacks(files.map(file => file.name));
  };
  return { ...config, stacks: config.stacks ?? detect(), configSource: configured ? 'forge.config.json' : 'auto-detected',
    adrRulesDir: config.adrRulesDir ?? 'docs/adr', protectedConfigs: config.protectedConfigs ?? [] };
}

export function effectiveProtectedConfigs(config: ReturnType<typeof loadProjectStackConfig>): string[] {
  return [...new Set(['.mutations', 'forge.config.json', 'forge-manifest.json', 'lefthook.yml',
    ...config.stacks.flatMap(id => STACK_PACKS[id].protectedConfigs), ...config.protectedConfigs])];
}
