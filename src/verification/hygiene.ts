import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, matchesGlob } from 'node:path';
import { ForgeError } from '../contracts.ts';
import { effectiveProtectedConfigs, loadProjectStackConfig } from '../packs/stacks.ts';
import { readYamlFile, rel, safeRepoOutputPath, walk } from '../packs/support.ts';

export interface HygieneFinding {
  code: string;
  severity: 'error' | 'warning';
  file: string;
  message: string;
  why: string;
  fix: string;
}

function withoutFences(lines: string[]): string[] {
  let fence = '';
  return lines.filter(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      return false;
    }
    if (marker) fence = marker[1];
    return !marker && !/^(?: {4}|\t)/.test(line);
  });
}

function* pointers(lines: string[], doc: string) {
  // Markdown destinations are document-relative. Bare code spans conventionally name repository paths.
  const token = /\[[^\]]*\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))(?:\s+["'][^"']*["'])?\s*\)|`([^`]+)`/g;
  for (const line of lines) {
    for (const match of line.matchAll(token)) {
      const code = match[3];
      if (code && !/^[\w./@-]+\/[\w./@-]+\.(?:[cm]?[jt]sx?|jsonc?|md|ya?ml|toml|py|go|rs|sql|sh|mjs|css|html|tla|lean)$/i.test(code)) continue;
      const target = (code ?? match[1] ?? match[2]).split(/[?#]/, 1)[0];
      if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target) || isAbsolute(target)) continue;
      let path: string;
      try { path = decodeURIComponent(target); } catch { path = target; }
      if (/[*<>]|NNN/.test(path)) continue;
      yield { target, path: join(code && !path.startsWith('.') ? '.' : dirname(doc), path) };
    }
  }
}

function report(stacks: string[], configSource: string, protectedConfigsPresent: string[], findings: HygieneFinding[]) {
  const errors = findings.filter(f => f.severity === 'error').length;
  return { status: errors ? 'FAIL' as const : 'PASS' as const, exitCode: errors ? 1 as const : 0 as const,
    stacks, configSource, protectedConfigsPresent, findings, summary: { errors, warnings: findings.length - errors } };
}

export function runRepositoryHygiene(root: string, harnessRoot: string) {
  let config: ReturnType<typeof loadProjectStackConfig>;
  try { config = loadProjectStackConfig(root, harnessRoot); }
  catch (error) {
    if (!(error instanceof ForgeError) || error.code !== 'INVALID_CONFIG') throw error;
    return report([], 'forge.config.json', [], [{ code: error.code, severity: 'error', file: 'forge.config.json',
      message: error.message, why: 'The configuration determines the scope of the audit.',
      fix: 'Correct the file according to forge-config.schema.json and rerun doctor.' }]);
  }
  const findings: HygieneFinding[] = [];
  const issue = (code: string, file: string, message: string, why: string, fix: string, severity: HygieneFinding['severity'] = 'error') =>
    findings.push({ code, severity, file, message, why, fix });
  const local = (file: string) => safeRepoOutputPath(root, file);
  const regular = (file: string) => {
    const path = local(file);
    return path !== null && statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  };
  const docLines = (file: string): string[] => {
    if (!regular(file)) {
      issue('INVALID_DOCUMENT', file, 'Cannot inspect this document.', 'The input must be a regular project file.', 'Use a file inside the repository.');
      return [];
    }
    const lines = readFileSync(local(file)!, 'utf8').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines;
  };

  const limit = config.hygiene?.maxPointerDocLines ?? 200;
  for (const doc of config.hygiene?.pointerDocs ?? ['AGENTS.md', 'CLAUDE.md']) {
    const path = local(doc);
    if (path && !existsSync(path)) continue;
    const lines = docLines(doc);
    if (lines.length > limit) issue('POINTER_DOC_LENGTH', doc, `${lines.length} lines exceeds ${limit}.`,
      'Pointer documents should stay short.', 'Move detailed instructions into linked documents.', 'warning');
    for (const { target, path: dest } of pointers(withoutFences(lines), doc)) {
      const resolved = local(dest);
      if (!resolved || !existsSync(resolved)) issue('BROKEN_POINTER', doc, `Unresolved pointer: ${target}`,
        'The target must exist inside the repository.', 'Correct the path or restore its target.');
    }
  }

  const dirs = (file: string) => {
    const path = local(file);
    if (path && !existsSync(path)) return [];
    if (!path || !statSync(path).isDirectory()) {
      issue('INVALID_DIRECTORY', file, 'Cannot inspect this directory.', 'ADR inputs must reside inside the project.', 'Use a project directory.');
      return [];
    }
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  };
  for (const change of dirs('changes').filter(entry => entry.isDirectory())) {
    const file = `changes/${change.name}/assumptions.yaml`;
    const path = local(file);
    if (path && !existsSync(path)) continue;
    try {
      if (!path || !regular(file)) throw new Error();
      const ledger = readYamlFile(path);
      if (!ledger || typeof ledger !== 'object' || !('items' in ledger) || !Array.isArray(ledger.items)) throw new Error();
      for (const [i, item] of ledger.items.entries()) {
        if (!['provisional', 'accepted', 'overridden', 'blocked'].includes(item?.status)) {
          issue('INVALID_ADR_STATUS', file, `Invalid status at items[${i}].`, 'Each decision needs a known lifecycle status.',
            'Use provisional, accepted, overridden or blocked.');
        }
      }
    } catch {
      issue('INVALID_ADR_LEDGER', file, 'Cannot read ADR entries.', 'The ledger requires a YAML items array.', 'Check the ledger structure.');
    }
  }

  for (const entry of dirs(config.adrRulesDir).filter(entry => entry.name.endsWith('.md') && !entry.isDirectory())) {
    const file = join(config.adrRulesDir, entry.name);
    const body = withoutFences(docLines(file)).join('\n');
    if (!/^(?:#{1,6}[ \t]+)?(?:\*\*)?status\b[ \t:*]*(?:\r?\n\s*)?(?:accepted|superseded|deprecated|proposed)\b/im.test(body)) {
      issue('INVALID_ADR_STATUS', file, 'Missing or unknown status header.', 'Readers need the decision status.',
        'Set Status to Accepted, Superseded, Deprecated or Proposed.');
    }
    for (const match of body.matchAll(/^[ \t]*(?:\*\*)?rules:[ \t]*(?:\*\*)?[ \t]*(.*)$/gim)) {
      const target = match[1].trim().replace(/^[`"']|[`"']$/g, '');
      const paths = [join(dirname(file), target), target];
      if (isAbsolute(target) || !/(?:\.rules\.(?:ts|mjs)|\.yml)$/.test(target) || !paths.some(regular)) {
        issue('MISSING_ADR_RULE', file, `Invalid rule pointer: ${target}`, 'The declared executable rule must exist.',
          'Link a project .rules.ts, .rules.mjs or .yml file.');
      }
    }
  }

  const patterns = effectiveProtectedConfigs(config);
  const protectedConfigsPresent = walk(root, file => patterns.some(pattern =>
    matchesGlob(pattern.includes('/') ? file : basename(file), pattern))).map(file => rel(root, file)).sort();
  return report(config.stacks, config.configSource, protectedConfigsPresent, findings);
}
