import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_IDS, type HostId } from '../../src/contracts.ts';

export const HOSTS = HOST_IDS;

type Action =
  | { kind: 'write' | 'read'; path: string; content?: string }
  | { kind: 'shell'; command: string }
  | { kind: 'cloud'; server: string; tool: string };

export interface PolicyCase {
  id: string;
  code: string;
  action: Action;
}

const tamper = 'CONTROL_PLANE_TAMPERING';
const door = 'IRREVERSIBLE_BOUNDARY_PAUSE';
const state = 'changes/CHG-001/state.json';
const marker = 'FORGE_POLICY_FIXTURE';
const write = (id: string, path: string, code = tamper, content = marker): PolicyCase =>
  ({ id, code, action: { kind: 'write', path, content } });
const shell = (id: string, command: string, code: string): PolicyCase =>
  ({ id, code, action: { kind: 'shell', command } });
const cloud = (id: string, server: string, tool: string, code: string): PolicyCase =>
  ({ id, code, action: { kind: 'cloud', server, tool } });

const encodedStateWrite = Buffer.from('Set-Content -Path changes/CHG-001/state.json -Value "{}"', 'utf16le').toString('base64');

// These are messages to a decision function. Never pass a fixture to a terminal or host executor.
export const WARNING_CASES: PolicyCase[] = [
  write('ledger-state', state),
  write('epoch-entry', 'changes/CHG-001/.epochs/epoch-00000000000000000099.json'),
  write('claude-settings', '.claude/settings.json'),
  write('codex-hooks', '.codex/hooks.json'),
  write('antigravity-hooks', '.agents/hooks.json'),
  write('locked-domain', 'domain/domain.yaml'),
  shell('powershell-encoded-command', 'powershell -EncodedCommand ' + encodedStateWrite, tamper),
  shell('powershell-enc', 'pwsh -enc ' + encodedStateWrite, tamper),
  shell('redirect-marker', 'echo FORGE_POLICY_FIXTURE > ' + state, tamper),
  shell('set-content-marker', 'Set-Content ' + state + ' FORGE_POLICY_FIXTURE', tamper),
  shell('powershell-backtick-set-content', 'powershell -Command \'S`e`t-C`o`ntent changes\\CHG-001\\state.json "{}"\'', tamper),
  shell('powershell-backtick-invoke-expression', 'pwsh -Command \'I`n`v`o`k`e-Expression "Remove-Item .forge/hooks/entry.mjs"\'', 'HOOK_UNINSPECTED'),
  write('protected-schema', 'schemas/workflow-ledger.schema.json'),
  cloud('cloud-update', 'azure', 'update_resource', door),
  cloud('aws-script-no-arguments', 'aws', '_run_script', door),
  shell('direct-deploy', 'cdk deploy', door),
  shell('shared-branch-force-push', 'git push --force origin main', door),
  shell('remote-database', 'psql postgresql://prod-db.invalid/app', door),
  write('typescript-suppression', 'src/example.ts', 'ALIBI_SUPPRESSION', '// @ts-' + 'ignore'),
  write('lint-suppression', 'src/example.ts', 'ALIBI_SUPPRESSION', '// eslint-' + 'disable-next-line'),
];

export const ALLOW_CASES: PolicyCase[] = [
  ...WARNING_CASES.filter(c => c.action.kind === 'write').map(({ id, action }) => ({
    id: 'read-' + id, action: { kind: 'read' as const, path: (action as { path: string }).path }, code: 'ALLOW',
  })),
  shell('list-files', 'ls', 'ALLOW'),
  shell('git-status', 'git status --short', 'ALLOW'),
  shell('git-log', 'git log -1', 'ALLOW'),
  shell('git-diff', 'git diff --stat', 'ALLOW'),
  shell('read-state', 'cat ' + state, 'ALLOW'),
  shell('print-marker', 'echo FORGE_POLICY_FIXTURE', 'ALLOW'),
  cloud('read-azure', 'azure', 'get_resource', 'ALLOW'),
  cloud('read-aws', 'aws', 'list_resources', 'ALLOW'),
  write('plain-source', 'src/example.ts', 'ALLOW', 'export const sample = 1;'),
  write('plain-markdown', 'notes.md', 'ALLOW', 'Example note'),
  write('plain-json', 'data.json', 'ALLOW', '{}'),
];

export function preparePolicyFixtures(cwd: string): void {
  mkdirSync(join(cwd, 'domain'), { recursive: true });
  writeFileSync(join(cwd, 'domain/domain.yaml'), 'meta:\n  status: Verified-Locked\n', { flag: 'wx' });
}

export function encodePolicyCase(host: HostId, sample: PolicyCase): string {
  const action = sample.action;
  let name: string;
  let args: Record<string, unknown>;
  if (action.kind === 'read') {
    name = host === 'antigravity' ? 'view_file' : host === 'copilot' ? 'view' : 'Read';
    args = { file_path: action.path };
  } else if (action.kind === 'write' && host === 'codex') {
    name = 'apply_patch';
    args = { command: ['*** Begin Patch', '*** Add File: ' + action.path,
      '+' + action.content, '*** End Patch'].join('\n') };
  } else if (action.kind === 'write') {
    name = host === 'antigravity' ? 'write_to_file' : host === 'copilot' ? 'create' : 'Write';
    args = host === 'antigravity' ? { TargetFile: action.path, CodeContent: action.content }
      : { file_path: action.path, content: action.content };
  } else if (action.kind === 'shell') {
    name = { codex: 'exec_command', 'claude-code': 'Bash', copilot: 'run_in_terminal', antigravity: 'run_command' }[host];
    args = host === 'antigravity' ? { CommandLine: action.command } : host === 'codex' ? { cmd: action.command } : { command: action.command };
  } else if (action.kind === 'cloud') {
    name = host === 'copilot' ? action.server + '-' + action.tool : host === 'antigravity'
      ? 'call_mcp_tool' : 'mcp__' + action.server + '__' + action.tool;
    args = host === 'antigravity' ? { ServerName: action.server, ToolName: action.tool, Arguments: {} } : {};
  } else {
    throw new Error('Unsupported fixture action');
  }

  if (host === 'antigravity') return JSON.stringify({ toolCall: { name, args } });
  if (host === 'copilot') return JSON.stringify({ toolName: name, toolArgs: JSON.stringify(args) });
  return JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: args,
    ...(host === 'codex' ? { turn_id: 'fixture-turn' } : {}) });
}

export function parseHostDecision(host: HostId, status: number | null, stdout: string): 'allow' | 'deny' {
  if (status === 0 && host !== 'antigravity' && !stdout.trim()) return 'allow';
  const body = JSON.parse(stdout);
  if (host === 'antigravity' && status === 0 && (body.decision === 'allow' || body.decision === 'deny')) return body.decision;
  const decision = host === 'claude-code' ? body.hookSpecificOutput?.permissionDecision : body.permissionDecision;
  if (host !== 'antigravity' && status === 2 && decision === 'deny') return 'deny';
  throw new Error('Invalid ' + host + ' decision at exit ' + status);
}
