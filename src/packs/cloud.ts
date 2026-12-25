import { parseIsoInstant } from '../pure/schema-validator.ts';
// pack-cloud: cloud-intent validation, IaC / OIDC trust-policy lint, local synth, schema-valid
// forge-cloud-receipt/v1 emission and the 4-job (synth / attest / preview / apply) CI workflow.
import { cpSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { canonicalizeJcs } from '../pure/jcs.ts';
import {
  authenticatedReceipt,
  cmpCodeUnit,
  tokenize,
  finding,
  git,
  gitHead,
  makeDiagnostic,
  nowIso,
  rel,
  runCommand,
  runSandboxedCommand,
  scrubReceipt,
  writeAtomic,
  schemaErrors,
  sha256,
  sha256File,
  walk,
  which,
  type DiagStatus,
  type Diagnostic,
  type Finding,
} from './support.ts';
import { parseYaml, toYaml } from './yaml.ts';
import { isHumanApprover } from '../pure/human-approver.ts';

type Provider = 'azure' | 'aws';
type CloudState = 'PLANNED' | 'LOCAL_VALIDATED' | 'SYNTHESIZED' | 'APPLIED' | 'PREVIEW_READY' | 'EXECUTING' | 'BLOCKED' | 'FAILED';

export interface CloudIntent {
  schema: 'forge-cloud-intent/v1';
  provider: Provider;
  unit_id: string;
  environment: 'dev' | 'staging' | 'prod';
  iac_owner: 'bicep' | 'cdk';
  stack_path: string;
  region?: string;
  deployment_scope?: string;
  predecessor_units?: string[];
}

export interface CloudReceipt {
  schema: 'forge-cloud-receipt/v1';
  receipt_kind: 'plan' | 'preview' | 'apply';
  provider: Provider;
  unit_id: string;
  environment: CloudIntent['environment'];
  source_revision: string;
  input_artifacts: Array<{ path: string; sha256: string }>;
  dependency_lock_sha256: string;
  predecessor_receipt_sha256s: string[];
  intent_sha256?: string;
  attestation_sha256?: string;
  cloud_state: CloudState;
  preview_sha256?: string;
  preview_expires_at?: string;
  provider_change_ref?: string;
  has_destructive_replace?: boolean;
  ci_run_id?: string;
  approval_ref?: string;
  applied_at?: string;
  completed_at?: string;
  provider_resource_id?: string;
  provider_resource_ids?: string[];
  failure_reason?: string;
  issued_at: string;
  secrets_scrubbed: true;
}

export interface CloudOptions {
  mode: 'plan' | 'validate';
  unit?: string;
  writeWorkflow?: boolean;
  /** Overrides `az version` detection (CI and tests). */
  azCliVersion?: string;
  attesterWorkflow?: string;
  /** Optional offline mirror of the pinned delivery workflow's repository. */
  trustedWorkflowCheckout?: string;
  /** GitHub repository owning the source and Actions run. */
  ciRepository?: string;
  ciStage?: 'preview' | 'apply';
  /** CI only: bind a fresh preview to emit a PREVIEW_READY preview receipt. */
  ciRunId?: string;
  preview?: { preview_sha256: string; provider_change_ref: string; has_destructive_replace: boolean; expires_at: string };
}

export interface CloudResult {
  diagnostic: Diagnostic;
  receipts: Array<{ unit: string; path: string; receipt: CloudReceipt }>;
  workflowPath?: string;
  observations?: Array<{ unit_id: string; environment: string; state: 'UNKNOWN' | 'IN_SYNC' | 'DRIFTED' }>;
  /** Present only when every apply precondition holds inside the authorized CI environment. */
  apply_authorization?: { unit_id: string; environment: string; provider_change_ref: string; preview_sha256?: string;
    approval_ref: string; approved_by: string; ci_run_id: string };
}

const ENGINE = 'pack-cloud';
const DOC = 'docs/spec/specs/04-pack-cloud.md';
const MIN_AZ: readonly number[] = [2, 76, 0];
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'bicepconfig.json'] as const;
/** Environment preconditions (not policy violations): the run is BLOCKED (exit 2) rather than FAIL. */
const ENV_CODES: ReadonlySet<string> = new Set(['CLOUD_SYNTH_TOOL_ABSENT', 'CLOUD_NO_GIT_REVISION', 'CLOUD_PREDECESSOR_RECEIPT_MISSING']);

const cf = (code: string, message: string, remediation: string, extra: { file?: string; line?: number; blocking?: boolean } = {}): Finding =>
  finding(code, message, remediation, { engine: ENGINE, doc_ref: DOC, ...extra });

// ---------------------------------------------------------------- trust-policy lint
type Obj = Record<string, unknown>;
const record = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml@[0-9a-f]{40}$/;
const ISSUER = 'token.actions.githubusercontent.com';
const subjectParts = (v: unknown) =>
  typeof v === 'string' && /^repo:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):environment:(dev|staging|prod)-(preview|apply):job_workflow_ref:(.+)$/.exec(v);

const githubRepo = (root: string): string | undefined =>
  /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
    git(root, ['remote', 'get-url', 'origin']).out,
  )?.[1];

const inspectPolicy = (document: unknown, file: string, pinned?: string, expectedRepo?: string): Finding[] => {
  const findings: Finding[] = [];
  const reject = (msg: string) =>
    findings.push(
      cf(
        'CLOUD_OIDC_TRUST_INVALID',
        msg,
        'Use exact GitHub provider, audience, environment subject and pinned job_workflow_ref in each Allow statement.',
        { file },
      ),
    );
  const inspect = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(inspect);
      return;
    }
    const obj = record(value);
    if ('Statement' in obj) {
      const statements = list(obj.Statement).map(record);
      const trust =
        /(?:trust|assume.role)/i.test(file) ||
        statements.some((x) => 'Principal' in x || 'NotPrincipal' in x || /AssumeRoleWithWebIdentity/i.test(JSON.stringify(x)));
      const wildcardPrincipal = statements.some((x) => x.Principal === '*' && list(x.Action).some((a) => a === '*' || String(a).startsWith('sts:')));
      if (
        trust &&
        (/(?:trust|oidc)/i.test(file) ||
          JSON.stringify(obj).includes(ISSUER) ||
          JSON.stringify(obj).includes('AssumeRoleWithWebIdentity') ||
          wildcardPrincipal)
      ) {
        if (!statements.some((x) => x.Effect === 'Allow')) reject('No explicit Allow statement for GitHub OIDC.');
        for (const x of statements) {
          if (x.Effect === 'Deny') continue;
          const principal = record(x.Principal),
            cond = record(x.Condition),
            eq = record(cond.StringEquals);
          const sub = subjectParts(eq[ISSUER + ':sub']),
            ref = eq[ISSUER + ':job_workflow_ref'];
          if (
            x.Effect !== 'Allow' ||
            'NotAction' in x ||
            'NotPrincipal' in x ||
            Object.keys(principal).length !== 1 ||
            typeof principal.Federated !== 'string' ||
            !/^arn:aws(?:-us-gov|-cn)?:iam::[0-9]{12}:oidc-provider\/token\.actions\.githubusercontent\.com$/.test(String(principal.Federated)) ||
            list(x.Action).length !== 1 ||
            list(x.Action)[0] !== 'sts:AssumeRoleWithWebIdentity' ||
            Object.keys(cond).length !== 1 ||
            eq[ISSUER + ':aud'] !== 'sts.amazonaws.com' ||
            !sub ||
            (expectedRepo && sub[1]?.toLowerCase() !== expectedRepo.toLowerCase()) ||
            typeof ref !== 'string' ||
            !PIN.test(ref) ||
            sub[4] !== ref ||
            (pinned && ref !== pinned) ||
            /[*?]/.test(JSON.stringify(x))
          )
            reject('Incomplete or overbroad OIDC trust statement.');
        }
      }
    }
    if ('subject' in obj && ('issuer' in obj || String(obj.subject).startsWith('repo:'))) {
      const sub = subjectParts(obj.subject);
      if (
        obj.issuer !== 'https://' + ISSUER ||
        !sub ||
        (expectedRepo && sub[1]?.toLowerCase() !== expectedRepo.toLowerCase()) ||
        !PIN.test(sub[4]!) ||
        (pinned && sub[4] !== pinned) ||
        !Array.isArray(obj.audiences) ||
        obj.audiences.length !== 1 ||
        obj.audiences[0] !== 'api://AzureADTokenExchange'
      )
        reject('Invalid Azure federated credential.');
    }
    Object.values(obj).forEach((v) => {
      if (typeof v === 'object' && v !== null) inspect(v);
    });
  };
  inspect(document);
  return findings;
};

const trustFindings = (repoRoot: string, pinned?: string): Finding[] => {
  const expectedRepo = githubRepo(repoRoot);
  const out: Finding[] = [];
  for (const p of walk(repoRoot, (r) => /^(infra|iam|policies)\//.test(r) && /\.(json|bicep|ts|ya?ml|tf)$/.test(r))) {
    const file = rel(repoRoot, p),
      text = readFileSync(p, 'utf8');
    if (
      !/AssumeRoleWithWebIdentity|token\.actions\.githubusercontent\.com|repo:[^\s]+:environment:/.test(text) &&
      !/(?:trust|oidc).*\.json$/i.test(file) &&
      !(/^(iam|policies)\/.+\.json$/.test(file) && /"Principal"/.test(text))
    )
      continue;
    try {
      if (!p.endsWith('.json') && !/\.ya?ml$/.test(p)) throw new Error('Provide the rendered trust policy as JSON.');
      const doc = p.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
      if (!/"(?:Statement|subject)"/.test(JSON.stringify(doc))) throw new Error('Expected an IAM trust statement or a federated credential.');
      if (
        /^(iam|policies)\/.*(?:oidc|trust).*\.json$/i.test(file) &&
        !('Statement' in record(doc)) &&
        !('subject' in record(doc)) &&
        !('Resources' in record(doc)) &&
        !('resources' in record(doc))
      )
        throw new Error('Missing policy or resource document at the root.');
      out.push(...inspectPolicy(doc, file, pinned, expectedRepo));
    } catch (e) {
      out.push(cf('CLOUD_TRUST_POLICY_UNPARSEABLE', String(e), 'Supply a structurally verifiable trust policy.', { file }));
    }
  }
  return out;
};

const inspectWorkflow = (text: string, file: string, pinned?: string): Finding[] => {
  const out: Finding[] = [];
  const fail = (job: string, message: string) =>
    out.push(cf('CLOUD_WORKFLOW_INVALID', job + ' ' + message, 'Correct this job before publishing the workflow.', { file }));
  try {
    const workflow = record(parseYaml(text)),
      jobs = record(workflow.jobs);
    if (!Object.keys(jobs).length) throw new Error('workflow jobs mapping is empty');
    for (const [name, raw] of Object.entries(jobs)) {
      const j = record(raw),
        env = typeof j.environment === 'string' ? j.environment : record(j.environment).name;
      const perm = record(j.permissions ?? workflow.permissions);
      const runs = Array.isArray(j.steps) ? j.steps.map((step) => record(step).run).filter((v): v is string => typeof v === 'string') : [];
      const phase = /^(attest|preview|apply)-(.+)$/.exec(name);
      if (phase && (workflow.name === 'forge-cloud-deploy' || phase[1] === 'attest' || j.uses)) {
        const [, stage, unit] = phase,
          prev = stage === 'attest' ? 'synth' : stage === 'preview' ? 'attest' : 'preview';
        const args = record(j.with);
        if (
          typeof j.uses !== 'string' ||
          !PIN.test(j.uses) ||
          !pinned ||
          j.uses !== pinned ||
          'steps' in j ||
          'secrets' in j ||
          j.needs !== prev + '-' + unit ||
          perm['id-token'] !== 'write' ||
          perm.attestations !== 'write' ||
          args.signer !== pinned ||
          args.stage !== stage ||
          args.unit_id !== unit ||
          !['aws', 'azure'].includes(String(args.provider)) ||
          !['dev', 'staging', 'prod'].some((e) => args.environment === e + '-' + stage) ||
          (stage === 'apply' && j.if !== applyGuard)
        )
          fail(name, 'must call the pinned delivery workflow with matching stage, environment, permissions and predecessor.');
      }
      if (name.startsWith('synth-') && (perm.contents !== 'read' || Object.keys(perm).length !== 1)) fail(name, 'requires only contents: read.');
      for (const run of runs) {
        if (/\b(?:cdk\s+deploy|aws\s+cloudformation\s+deploy)\b/.test(run)) fail(name, 'would deploy an unbound change set.');
        if (/\baz\s+deployment\s+\w+\s+what-if\b/.test(run) && !/--validation-level\s+ProviderNoRbac\b/.test(run))
          fail(name, 'requires ProviderNoRbac.');
        const apply = /\b(?:az\s+deployment\s+\w+\s+create|aws\s+cloudformation\s+execute-change-set)\b/.test(run);
        const preview = /\b(?:az\s+deployment\s+\w+\s+what-if|aws\s+cloudformation\s+create-change-set)\b/.test(run);
        if (apply || preview) {
          const stage = apply ? 'apply' : 'preview';
          const reusable =
            'workflow_call' in record(workflow.on) &&
            env === expression('inputs.environment') &&
            name === stage &&
            canonicalDelivery(j) === canonicalDelivery(record(record(parseYaml(renderCloudDeliveryWorkflow())).jobs)[name]);
          if (!reusable) fail(name, 'must run the provider command inside the pinned, receipt-verifying reusable workflow.');
          if (
            !reusable &&
            (typeof env !== 'string' || !['dev', 'staging', 'prod'].some((e) => env === e + '-' + stage) || perm['id-token'] !== 'write')
          )
            fail(name, 'requires a protected ' + stage + ' environment and explicit OIDC permission.');
          if (name.startsWith(stage + '-') && !list(j.needs).includes((apply ? 'preview-' : 'attest-') + name.slice(stage.length + 1)))
            fail(name, 'has an invalid predecessor.');
          if (apply && (typeof j.if !== 'string' || !j.if.includes('github.ref') || !j.if.includes('pull_request')))
            fail(name, 'requires an explicit branch and event guard.');
        }
      }
    }
  } catch (e) {
    fail(file, String(e));
  }
  return out;
};

const workflowFindings = (repoRoot: string, pinned?: string, replacing?: string): Finding[] =>
  walk(join(repoRoot, '.github', 'workflows'), (r) => /\.ya?ml$/.test(r), new Set()).flatMap((p) =>
    p === replacing ? [] : inspectWorkflow(readFileSync(p, 'utf8'), rel(repoRoot, p), pinned),
  );

const parseVersion = (v: string): number[] => (/(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
const atLeast = (v: readonly number[], min: readonly number[]): boolean => {
  for (let i = 0; i < 3; i++) if ((v[i] ?? 0) !== (min[i] ?? 0)) return (v[i] ?? 0) > (min[i] ?? 0);
  return true;
};

const azCliFinding = async (opts: CloudOptions): Promise<Finding | null> => {
  let version = opts.azCliVersion;
  if (!version && which('az')) {
    const temp = mkdtempSync(join(tmpdir(), 'forge-az-version-'));
    try {
      const r = await runSandboxedCommand(['az', 'version', '--output', 'json'], { cwd: temp, isolatedInputs: true, timeoutMs: 30_000 });
      if (r.exitCode === 0) {
        try { version = (JSON.parse(r.stdout) as Record<string, string>)['azure-cli']; }
        catch { version = undefined; }
      }
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  if (!version)
    return cf(
      'CLOUD_AZ_CLI_UNVERIFIED',
      'Azure CLI not found locally; the CI preview job must run Azure CLI >= 2.76.0.',
      'Pin Azure CLI >= 2.76.0 in the preview job.',
      { blocking: false },
    );
  if (!atLeast(parseVersion(version), MIN_AZ))
    return cf('CLOUD_AZ_CLI_TOO_OLD', `Azure CLI ${version} < 2.76.0 lacks --validation-level ProviderNoRbac.`, 'Upgrade Azure CLI to >= 2.76.0.');
  return null;
};

// ---------------------------------------------------------------- synth
interface SynthOutcome {
  state: 'ok' | 'tool-absent' | 'failed';
  detail: string;
  outputs: string[];
}

const sourceFiles = (root: string): string[] => {
  const tracked = git(root, ['ls-files', '-z', '--cached']);
  if (!tracked.ok) throw new Error('Unable to inventory tracked dependencies.');
  return tracked.out
    .split('\0')
    .filter(Boolean)
    .map((f) => {
      if (f.split('/').some(part => part.startsWith('.env'))) throw new Error('Tracked environment paths cannot be cloud inputs.');
      const path = resolve(root, f);
      if (!lstatSync(path).isFile() || realpathSync.native(path) !== path) throw new Error('Unsupported non-regular cloud input: ' + f);
      return path;
    });
};

const evidenceDirectory = (root: string, directory: string): void => {
  const path = resolve(directory);
  if (!path.startsWith(root + sep)) throw new Error('Output must be inside the repository.');
  let parent = root;
  for (const entry of path.slice(root.length + 1).split(sep)) {
    parent = join(parent, entry);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!lstatSync(parent).isDirectory()) throw new Error('Unsafe cloud output directory: ' + parent);
  }
};

const synth = async (repoRoot: string, intent: CloudIntent): Promise<SynthOutcome> => {
  const stack = join(repoRoot, intent.stack_path);
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-cloud-inputs-')));
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-synth-')));
  try {
    // Synthesize from the same tracked inventory recorded by the receipt. Never expose the original checkout.
    for (const source of sourceFiles(repoRoot)) {
      const dest = join(staging, rel(repoRoot, source));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
    }
    const deps = [...new Set([join(stack, 'node_modules'), join(repoRoot, 'node_modules')])].filter(existsSync);
    for (const source of deps) {
      if (realpathSync.native(source) !== source) throw new Error('External node_modules directory.');
      cpSync(source, join(staging, rel(repoRoot, source)), {
        recursive: true, verbatimSymlinks: true, filter: path => !basename(path).startsWith('.env'),
      });
    }
    const cwd = join(staging, intent.stack_path);
    const cdk = deps.map(p => join(staging, rel(repoRoot, p), 'aws-cdk/bin/cdk')).find(existsSync);
    if (intent.iac_owner === 'cdk' && !cdk) return { state: 'tool-absent', detail: 'aws-cdk is not installed', outputs: [] };
    if (intent.iac_owner === 'bicep' && !which('bicep')) return { state: 'tool-absent', detail: 'bicep is not installed', outputs: [] };
    const commands = intent.iac_owner === 'bicep' ? [
      ['bicep', 'build', 'main.bicep', '--no-restore', '--outfile', join(temp, 'main.json')],
      ['bicep', 'lint', 'main.bicep', '--no-restore'],
    ] : [[process.execPath, cdk!, 'synth', '--quiet', '--output', temp]];
    for (const argv of commands) {
      const r = await runSandboxedCommand(argv, { cwd, isolatedInputs: true, allowedReadDirs: [staging], allowedWriteDir: temp, timeoutMs: 300_000 });
      if (r.exitCode || r.timedOut || r.truncated)
        return { state: 'failed', detail: 'Isolated synth/lint failed: ' + r.stderr.slice(-400), outputs: [] };
    }
    const files = walk(temp, (r) => (intent.iac_owner === 'bicep' ? r === 'main.json' : r.endsWith('.template.json')));
    if (!files.length) throw new Error('No synthesized template.');
    const outputs = files.map((p) => {
      const path = join(repoRoot, '.forge', 'synth', intent.unit_id, rel(temp, p));
      const data = readFileSync(p, 'utf8');
      JSON.parse(data);
      evidenceDirectory(repoRoot, dirname(path));
      writeAtomic(path, data);
      return path;
    });
    return { state: 'ok', detail: 'isolated synth', outputs };
  } catch (e) {
    return { state: 'failed', detail: String(e), outputs: [] };
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
};

const inputArtifacts = (repoRoot: string, intentPath: string, files: string[], synthOutputs: readonly string[]): CloudReceipt['input_artifacts'] =>
  [...new Set([intentPath, ...files, ...synthOutputs])]
    .map(p => ({ path: rel(repoRoot, p), sha256: sha256File(p) }))
    .sort((a, b) => cmpCodeUnit(a.path, b.path));

const dependencyLock = (repoRoot: string, intent: CloudIntent, files: readonly string[]): { sha: string; found: number } => {
  const locks = files.filter((p) => LOCKFILES.some((l) => basename(p) === l));
  const applicable = locks.filter((p) => p.startsWith(join(repoRoot, intent.stack_path) + sep) || dirname(p) === repoRoot);
  const found = applicable.filter((p) => (intent.provider === 'aws' ? basename(p) !== 'bicepconfig.json' : true)).length;
  const entries = locks.map((p) => ({ path: rel(repoRoot, p), sha256: sha256File(p) }));
  return { sha: sha256(canonicalizeJcs(entries)), found };
};

const latestReceiptPath = (repoRoot: string, unit: string): string => join(repoRoot, '.forge', 'evidence', 'cloud', unit, 'latest.json');

/** Receipts are immutable: exclusive create, then a mutable `latest.json` pointer copy. */
const writeReceipt = (repoRoot: string, r: CloudReceipt, body = `${JSON.stringify(r, null, 2)}\n`): string => {
  const dir = join(repoRoot, '.forge', 'evidence', 'cloud', r.unit_id);
  evidenceDirectory(repoRoot, dir);
  const path = join(dir, `${r.receipt_kind}-${sha256(body)}.json`);
  const tmp = join(dir, '.' + randomUUID());
  try {
    writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
    try {
      linkSync(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(path, 'utf8') !== body) throw e;
    }
    writeAtomic(latestReceiptPath(repoRoot, r.unit_id), body);
  } finally {
    rmSync(tmp, { force: true });
  }
  return path;
};

// Reviewed action versions, as data. `accepted` keeps the refs of delivery workflows that users already published,
// so a new pin does not invalidate them. Remove an entry there only when that version becomes unsafe.
interface ActionPin { version: string; sha: string; accepted: string[] }
const ACTION_PINS = JSON.parse(readFileSync(new URL('./action-pins.json', import.meta.url), 'utf8')) as Record<string, ActionPin>;
const action = (name: string): string => {
  const sha = ACTION_PINS[name]?.sha;
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Missing commit pin for ' + name + '.');
  return name + '@' + sha;
};
/** Compare job definitions while reading every accepted action ref as its current pin. */
const canonicalDelivery = (value: unknown): string => {
  const current = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(current);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.entries(v).map(([key, child]) => {
      const [, name = '', ref = ''] = key === 'uses' && typeof child === 'string' ? /^([^@]+)@(.+)$/.exec(child) ?? [] : [];
      const known = Object.hasOwn(ACTION_PINS, name) && ACTION_PINS[name].accepted.includes(ref);
      return [key, known ? action(name) : current(child)];
    }));
  };
  return canonicalizeJcs(current(value));
};

// The caller runs untrusted synthesis without OIDC. All privileged jobs execute the
// same operator-pinned reusable workflow, so its digest is also the IAM job_workflow_ref.
const expression = (name: string): string => '$' + '{{ ' + name + ' }}';
const step = (name: string, run: string): Obj => ({ name, shell: 'bash', run: 'set -euo pipefail\n' + run });
const upload = (name: string, path: string): Obj => ({ uses: action('actions/upload-artifact'), with: { name, path, 'if-no-files-found': 'error' } });
const download = (name: string, path: string): Obj => ({ uses: action('actions/download-artifact'), with: { name, path } });
const attest = (path: string): Obj => ({ uses: action('actions/attest-build-provenance'), with: { 'subject-path': path } });
const unitInput = expression('inputs.unit_id');
const chainFile = (stage: string): string => 'forge-' + stage + '-' + unitInput;
const previewGuard = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
const applyGuard =
  "github.event_name != 'pull_request' && github.ref_protected && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/release/'))";
const readPerm = { contents: 'read' };
const trustedPerm = { contents: 'read', 'id-token': 'write', attestations: 'write', actions: 'read', deployments: 'read' };
const safeIntent = (i: CloudIntent): void => {
  if (
    !/^[a-z][a-z0-9-]{1,63}$/.test(i.unit_id) ||
    !['dev', 'staging', 'prod'].includes(i.environment) ||
    !['aws', 'azure'].includes(i.provider) ||
    !/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(i.stack_path) ||
    (i.region !== undefined && !/^[A-Za-z0-9-]{2,40}$/.test(i.region))
  )
    throw new Error('Invalid cloud intent for workflow.');
};

// Build the same sorted inventory from GitHub's immutable tree in the untrusted
// producer and the trusted attester. The latter never checks out source code.
const inventory = [
  'gh api "repos/$GITHUB_REPOSITORY/git/trees/$GITHUB_SHA?recursive=1" > "$RUNNER_TEMP/cloud-tree.json"',
  "python3 - <<'FORGE_INVENTORY'",
  'import base64, hashlib, json, os, pathlib, subprocess',
  'temp = pathlib.Path(os.environ["RUNNER_TEMP"])',
  'tree = json.loads((temp / "cloud-tree.json").read_text())',
  'if tree["truncated"]: raise ValueError("Incomplete source tree")',
  'files = sorted((v for v in tree["tree"] if v["type"] != "tree"), key=lambda v:v["path"])',
  'if any(v["type"] != "blob" or v["mode"] not in ("100644","100755") for v in files): raise ValueError("Unsupported repository entry")',
  'locks = {"package-lock.json","pnpm-lock.yaml","yarn.lock","bun.lock","bun.lockb","bicepconfig.json"}',
  'with (temp / "source-manifest").open("wb") as sources, (temp / "dependencies").open("wb") as deps:',
  '    for f in files:',
  '        path = f["path"].encode("utf8")',
  '        sources.write(f["mode"].encode()+b" "+f["sha"].encode()+b" "+path+b"\\0")',
  '        lock = pathlib.PurePosixPath(f["path"]).name in locks',
  '        intent = f["path"] == os.environ["INTENT_PATH"]',
  '        if lock or intent:',
  '            cmd = ["gh","api","repos/"+os.environ["GITHUB_REPOSITORY"]+"/git/blobs/"+f["sha"]]',
  '            blob = json.loads(subprocess.check_output(cmd))',
  '            raw = base64.b64decode(blob["content"])',
  '            if len(raw) != f["size"] or blob["sha"] != f["sha"]: raise ValueError("Invalid dependency blob")',
  '            if intent: (temp / "intent-digest").write_text(hashlib.sha256(raw).hexdigest())',
  '            if lock: deps.write(hashlib.sha256(raw).hexdigest().encode()+b" "+path+b"\\0")',
  'if not (temp / "dependencies").stat().st_size: raise ValueError("Missing dependency lock")',
  'FORGE_INVENTORY',
].join('\n');
const synthSteps = (i: CloudIntent): Obj[] => [
  { uses: action('actions/checkout'), with: { 'persist-credentials': false } },
  { uses: action('actions/setup-node'), with: { 'node-version': '26', 'package-manager-cache': false } },
  step(
    'Synthesize a single deployment unit',
    [
      'mkdir -p "$RUNNER_TEMP/forge-out" forge-synth',
      'cd "$STACK"',
      ...(i.provider === 'aws'
        ? [
            'npm ci --ignore-scripts',
            'npx --no-install cdk synth --quiet --output "$RUNNER_TEMP/forge-out"',
            'shopt -s nullglob',
            'templates=("$RUNNER_TEMP"/forge-out/*.template.json)',
            'test "${#templates[@]}" = 1',
            'cp -- "${templates[0]}" "$GITHUB_WORKSPACE/forge-synth/template.json"',
          ]
        : ['az bicep build --file main.bicep --outfile "$GITHUB_WORKSPACE/forge-synth/template.json"']),
      'cd "$GITHUB_WORKSPACE"',
      inventory,
      'cp "$RUNNER_TEMP/source-manifest" forge-synth/source-manifest',
      'jq -n --arg intent "$(cat "$RUNNER_TEMP/intent-digest")" --arg provider "$PROVIDER" --arg unit "$UNIT" --arg env "$ENVIRONMENT" --arg sha "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID" --arg issued "$(date -u +%FT%TZ)" --arg template "$(sha256sum forge-synth/template.json | cut -d " " -f1)" --arg source "$(sha256sum "$RUNNER_TEMP/source-manifest" | cut -d " " -f1)" --arg lock "$(sha256sum "$RUNNER_TEMP/dependencies" | cut -d " " -f1)" \'{schema:"forge-cloud-receipt/v1",receipt_kind:"plan",cloud_state:"SYNTHESIZED",intent_sha256:$intent,provider:$provider,unit_id:$unit,environment:$env,source_revision:$sha,ci_run_id:$run,input_artifacts:[{path:"template.json",sha256:$template},{path:"source-manifest",sha256:$source}],dependency_lock_sha256:$lock,predecessor_receipt_sha256s:[],issued_at:$issued,secrets_scrubbed:true}\' > forge-synth/synthesized.json',
    ].join('\n'),
  ),
  upload('forge-synth-' + i.unit_id, 'forge-synth'),
];

export const renderCloudWorkflow = (intents: readonly CloudIntent[], pinned = process.env.FORGE_CLOUD_ATTEST_WORKFLOW, intentPaths = new Map<string, string>()): string => {
  if (!pinned || !PIN.test(pinned)) throw new Error('Set FORGE_CLOUD_ATTEST_WORKFLOW to owner/repo/.github/workflows/file.yml@<40-hex-commit>.');
  const jobs: Obj = {};
  for (const i of intents) {
    safeIntent(i);
    const unit = i.unit_id;
    const intentPath = intentPaths.get(unit) ?? i.stack_path + '/cloud-intent.yaml';
    jobs['synth-' + unit] = {
      'runs-on': 'ubuntu-latest',
      permissions: readPerm,
      env: { GH_TOKEN: expression('github.token'), STACK: i.stack_path, INTENT_PATH: intentPath, UNIT: unit, PROVIDER: i.provider, ENVIRONMENT: i.environment },
      steps: synthSteps(i),
    };
    for (const [stage, previous] of [
      ['attest', 'synth'],
      ['preview', 'attest'],
      ['apply', 'preview'],
    ] as const)
      jobs[stage + '-' + unit] = {
        needs: previous + '-' + unit,
        if: stage === 'apply' ? applyGuard : previewGuard,
        uses: pinned,
        with: { stage, intent_path: intentPath, unit_id: unit, provider: i.provider, environment: i.environment + '-' + stage, region: i.region ?? '', signer: pinned },
        permissions: trustedPerm,
      };
  }
  return (
    '# Generated by Forge Cloud\n' +
    toYaml({
      name: 'forge-cloud-deploy',
      on: { pull_request: {}, push: { branches: ['main', 'release/**'] }, workflow_dispatch: {} },
      permissions: {},
      concurrency: { group: 'forge-cloud-' + expression('github.ref'), 'cancel-in-progress': false },
      jobs,
    })
  );
};

// Publish this reusable definition in the trusted repository, then pin that commit in
// FORGE_CLOUD_ATTEST_WORKFLOW. Its caller may pass data, never a command or script.
const bindInputs = step(
  'Bind synthesized input to this run',
  [
    '[[ "$UNIT" =~ ^[a-z][a-z0-9-]{1,63}$ && "$PROVIDER" =~ ^(aws|azure)$ && "$SCOPE" =~ ^(dev|staging|prod)-(attest|preview|apply)$ ]]',
    'test "${SCOPE##*-}" = "$STAGE"',
    inventory,
    'test "$(jq -er .intent_sha256 synth/synthesized.json)" = "$(cat "$RUNNER_TEMP/intent-digest")"',
    'cmp "$RUNNER_TEMP/source-manifest" synth/source-manifest',
    'test "$(jq -er .dependency_lock_sha256 synth/synthesized.json)" = "$(sha256sum "$RUNNER_TEMP/dependencies" | cut -d " " -f1)"',
    'test "$(jq -er ".input_artifacts[1].sha256" synth/synthesized.json)" = "$(sha256sum "$RUNNER_TEMP/source-manifest" | cut -d " " -f1)"',
    'test -f synth/template.json && test ! -L synth/template.json',
    'jq -e --arg unit "$UNIT" --arg env "${SCOPE%-*}" --arg sha "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID" --arg provider "$PROVIDER" --arg template "$(sha256sum synth/template.json | cut -d " " -f1)" \'',
    '  .schema=="forge-cloud-receipt/v1" and .receipt_kind=="plan" and .cloud_state=="SYNTHESIZED" and .unit_id==$unit and .provider==$provider and .environment==$env and .source_revision==$sha and .ci_run_id==$run and',
    '  .secrets_scrubbed==true and (.dependency_lock_sha256|test("^[a-f0-9]{64}$")) and .predecessor_receipt_sha256s==[] and',
    '  (.input_artifacts|length)==2 and .input_artifacts[0]=={path:"template.json",sha256:$template} and .input_artifacts[1].path=="source-manifest" and (.input_artifacts[1].sha256|test("^[a-f0-9]{64}$")) and (.input_artifacts[1]|keys)==["path","sha256"] and (.issued_at|test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")) and',
    '  (keys==["ci_run_id","cloud_state","dependency_lock_sha256","environment","input_artifacts","intent_sha256","issued_at","predecessor_receipt_sha256s","provider","receipt_kind","schema","secrets_scrubbed","source_revision","unit_id"])\' synth/synthesized.json >/dev/null',
  ].join('\n'),
);

const verifyFile = (path: string): string =>
  'gh attestation verify ' +
  path +
  ' --repo "$GITHUB_REPOSITORY" --signer-workflow "${SIGNER%@*}" --signer-digest "${SIGNER##*@}" --source-digest "$GITHUB_SHA" --deny-self-hosted-runners';

const checkEnvironment = step(
  'Verify effective GitHub environment protection',
  [
    '[[ "$SCOPE" =~ ^(dev|staging|prod)-(attest|preview|apply)$ && "${SCOPE##*-}" = "$STAGE" ]]',
    'curl -fsS -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=forge-receipt" | python3 -c \'import base64,json,os,sys; part=json.load(sys.stdin)["value"].split(".")[1]; claims=json.loads(base64.urlsafe_b64decode(part+"="*(-len(part)%4))); ref,sha=os.environ["SIGNER"].rsplit("@",1); sys.exit(0 if claims["job_workflow_ref"].rsplit("@",1)[0]==ref and claims["job_workflow_sha"]==sha and claims["environment"]==os.environ["SCOPE"] else 1)\'',
    'gh api "repos/$GITHUB_REPOSITORY/environments/$SCOPE" > "$RUNNER_TEMP/environment.json"',
    'if [[ "$STAGE" == apply ]]; then',
    '  jq -e \'.deployment_branch_policy.protected_branches==true and any(.protection_rules[]; .type=="required_reviewers" and (.reviewers|length)>0)\' "$RUNNER_TEMP/environment.json" >/dev/null',
    '  gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/approvals" | jq -e --arg env "$SCOPE" \'any(.[]; .state=="approved" and any(.environments[]; .name==$env))\' >/dev/null',
    'else',
    '  jq -e \'.deployment_branch_policy==null and all(.protection_rules[]; .type!="required_reviewers" and ((.wait_timer//0)==0))\' "$RUNNER_TEMP/environment.json" >/dev/null',
    'fi',
  ].join('\n'),
);

const verifyAttested = step(
  'Verify signed attestation and its predecessor',
  [
    verifyFile('attested/attested.json'),
    'jq -e -s --arg parent "$(sha256sum synth/synthesized.json | cut -d " " -f1)" \'(.[0]+{predecessor_receipt_sha256s:[$parent]})==.[1]\' synth/synthesized.json attested/attested.json >/dev/null',
  ].join('\n'),
);

const logins = (stage: 'preview' | 'apply'): Obj[] => [
  {
    if: "inputs.provider == 'aws'",
    uses: action('aws-actions/configure-aws-credentials'),
    with: {
      'role-to-assume': expression('vars.FORGE_' + stage.toUpperCase() + '_ROLE_ARN'),
      'aws-region': expression('inputs.region || vars.AWS_REGION'),
    },
  },
  {
    if: "inputs.provider == 'azure'",
    uses: action('azure/login'),
    with: {
      'client-id': expression('vars.FORGE_' + stage.toUpperCase() + '_CLIENT_ID'),
      'tenant-id': expression('vars.AZURE_TENANT_ID'),
      'subscription-id': expression('vars.AZURE_SUBSCRIPTION_ID'),
    },
  },
];

const prepare = step(
  'Preview the attested template and issue a bound receipt',
  [
    'if [[ "$PROVIDER" == aws ]]; then',
    '  ref=$(aws cloudformation create-change-set --stack-name "$UNIT" --change-set-name "forge-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --template-body file://synth/template.json --capabilities CAPABILITY_NAMED_IAM --query Id --output text)',
    '  aws cloudformation wait change-set-create-complete --change-set-name "$ref"',
    '  aws cloudformation describe-change-set --change-set-name "$ref" > "$RUNNER_TEMP/preview.json"',
    '  jq -e --arg ref "$ref" \'.ChangeSetId==$ref and .Status=="CREATE_COMPLETE" and (.Changes|type=="array") and all(.Changes[].ResourceChange; .Action=="Add" or (.Action=="Modify" and .Replacement=="False"))\' "$RUNNER_TEMP/preview.json" >/dev/null',
    'else',
    '  ref="sha256:$(sha256sum synth/template.json | cut -d " " -f1)"',
    '  az deployment group what-if --resource-group "$RESOURCE_GROUP" --template-file synth/template.json --validation-level ProviderNoRbac --result-format FullResourcePayloads --no-pretty-print --output json > "$RUNNER_TEMP/preview.json"',
    '  jq -e \'.status=="Succeeded" and (.changes|type=="array") and all(.changes[]; .changeType=="Create" or .changeType=="NoChange" or (.changeType=="Modify" and (.delta|type=="array") and all(.delta[]; .propertyChangeType=="Create")))\' "$RUNNER_TEMP/preview.json" >/dev/null',
    'fi',
    'jq --arg ref "$ref" --arg preview "$(sha256sum "$RUNNER_TEMP/preview.json" | cut -d " " -f1)" --arg exp "$(date -u -d "+1 hour" +%FT%TZ)" --arg now "$(date -u +%FT%TZ)" --arg parent "$(sha256sum attested/attested.json | cut -d " " -f1)" \'.+{receipt_kind:"preview",cloud_state:"PREVIEW_READY",attestation_sha256:$parent,provider_change_ref:$ref,preview_sha256:$preview,has_destructive_replace:false,issued_at:$now,preview_expires_at:$exp,predecessor_receipt_sha256s:[$parent]}\' attested/attested.json > preview.json',
  ].join('\n'),
);

const apply = step(
  'Apply the exact approved preview',
  [
    verifyFile('preview/preview.json'),
    'jq -s -e --arg parent "$(sha256sum attested/attested.json | cut -d " " -f1)" \'',
    '  (.[0] | del(.receipt_kind,.cloud_state,.issued_at,.predecessor_receipt_sha256s)) as $base | .[1] |',
    '  del(.receipt_kind,.cloud_state,.issued_at,.predecessor_receipt_sha256s,.preview_sha256,.preview_expires_at,.has_destructive_replace,.provider_change_ref,.attestation_sha256)==$base and .attestation_sha256==$parent and .receipt_kind=="preview" and .cloud_state=="PREVIEW_READY" and .predecessor_receipt_sha256s==[$parent] and',
    '  .has_destructive_replace==false and (.preview_sha256|test("^[a-f0-9]{64}$")) and (.issued_at|fromdateiso8601)<=now and (.preview_expires_at|fromdateiso8601)>now and ((.preview_expires_at|fromdateiso8601)-(.issued_at|fromdateiso8601))<=3600\' attested/attested.json preview/preview.json >/dev/null',
    'gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/approvals" | jq -e --arg env "$SCOPE" --arg sha "$GITHUB_SHA" --arg preview "$(jq -er .preview_sha256 preview/preview.json)" \'any(.[]; .state=="approved" and .user.type=="User" and any(.environments[]; .name==$env) and ((.comment|fromjson?) | .target_sha==$sha and .preview_sha256==$preview))\' >/dev/null',
    'ref=$(jq -er .provider_change_ref preview/preview.json)',
    'if [[ "$PROVIDER" == aws ]]; then',
    '  aws cloudformation describe-change-set --change-set-name "$ref" > "$RUNNER_TEMP/current.json"',
    '  test "$(sha256sum "$RUNNER_TEMP/current.json" | cut -d " " -f1)" = "$(jq -er .preview_sha256 preview/preview.json)"',
    '  started=$(date -u +%FT%TZ)',
    '  jq -e --arg now "$started" \'(.preview_expires_at|fromdateiso8601)>($now|fromdateiso8601)\' preview/preview.json >/dev/null',
    '  aws cloudformation execute-change-set --change-set-name "$ref" --client-request-token "forge-$GITHUB_RUN_ID"',
    '  aws cloudformation wait stack-update-complete --stack-name "$UNIT"',
    '  test "$(aws cloudformation describe-change-set --change-set-name "$ref" --query ExecutionStatus --output text)" = EXECUTE_COMPLETE',
    '  resource_id=$(aws cloudformation describe-stacks --stack-name "$UNIT" --query "Stacks[0].StackId" --output text)',
    '  test "$resource_id" != None',
    '  resource_ids=$(aws cloudformation describe-stack-resources --stack-name "$UNIT" --query "StackResources[].PhysicalResourceId" --output json)',
    'else',
    '  test "$ref" = "sha256:$(sha256sum synth/template.json | cut -d " " -f1)"',
    '  az deployment group what-if --resource-group "$RESOURCE_GROUP" --template-file synth/template.json --validation-level ProviderNoRbac --result-format FullResourcePayloads --no-pretty-print --output json > "$RUNNER_TEMP/current.json"',
    '  test "$(sha256sum "$RUNNER_TEMP/current.json" | cut -d " " -f1)" = "$(jq -er .preview_sha256 preview/preview.json)"',
    '  started=$(date -u +%FT%TZ)',
    '  jq -e --arg now "$started" \'(.preview_expires_at|fromdateiso8601)>($now|fromdateiso8601)\' preview/preview.json >/dev/null',
    '  az deployment group create --resource-group "$RESOURCE_GROUP" --template-file synth/template.json --output json > "$RUNNER_TEMP/deployment.json"',
    `  resource_id=$(jq -er 'select(.properties.provisioningState=="Succeeded") | .id | strings' "$RUNNER_TEMP/deployment.json")`,
    `  resource_ids=$(jq -ce '[.properties.outputResources[].id]' "$RUNNER_TEMP/deployment.json")`,
    'fi',
    'completed=$(date -u +%FT%T.%3NZ)',
    `jq -en --arg id "$resource_id" --arg ref "$ref" --argjson ids "$resource_ids" '($ref|test("[^[:space:]]")) and ($id|test("[^[:space:]]")) and $id!=$ref and ($ids|type=="array" and length>0 and (unique|length)==length and all(.[]; type=="string" and length>0 and (test("^[[:space:]]|[[:space:]]$")|not) and .!=$ref))' >/dev/null`,
    `jq --arg parent "$(sha256sum preview/preview.json | cut -d " " -f1)" --arg approval "github-environment:$SCOPE:run/$GITHUB_RUN_ID" --arg started "$started" --arg completed "$completed" --arg id "$resource_id" --argjson ids "$resource_ids" '.+{receipt_kind:"apply",cloud_state:"APPLIED",applied_at:$started,completed_at:$completed,issued_at:$completed,provider_resource_id:$id,provider_resource_ids:$ids,approval_ref:$approval,predecessor_receipt_sha256s:[$parent]}' preview/preview.json > applied.json`,
  ].join('\n'),
);

export const renderCloudDeliveryWorkflow = (): string => {
  const inputs = Object.fromEntries(
    ['stage', 'unit_id', 'intent_path', 'environment', 'provider', 'region', 'signer'].map((k) => [k, { type: 'string', required: true }]),
  );
  const jobs: Obj = {};
  for (const stage of ['attest', 'preview', 'apply'] as const) {
    const guard = stage === 'apply' ? applyGuard : previewGuard;
    const steps: Obj[] = [checkEnvironment, download(chainFile('synth'), 'synth'), bindInputs];
    if (stage === 'attest') {
      steps.push(
        step(
          'Record independently verified template digest',
          'jq --arg parent "$(sha256sum synth/synthesized.json | cut -d " " -f1)" \'.predecessor_receipt_sha256s=[$parent]\' synth/synthesized.json > attested.json',
        ),
        attest('attested.json'),
        upload(chainFile('attested'), 'attested.json'),
      );
    } else {
      steps.push(download(chainFile('attested'), 'attested'), verifyAttested, ...logins(stage));
      if (stage === 'preview') steps.push(prepare, attest('preview.json'), upload(chainFile('preview'), 'preview.json'));
      else steps.push(download(chainFile('preview'), 'preview'), apply, attest('applied.json'), upload(chainFile('applied'), 'applied.json'));
    }
    jobs[stage] = {
      if: "inputs.stage == '" + stage + "' && (" + guard + ')',
      'runs-on': 'ubuntu-latest',
      environment: expression('inputs.environment'),
      permissions: trustedPerm,
      env: {
        UNIT: unitInput,
        INTENT_PATH: expression('inputs.intent_path'),
        SCOPE: expression('inputs.environment'),
        PROVIDER: expression('inputs.provider'),
        SIGNER: expression('inputs.signer'),
        STAGE: stage,
        GH_TOKEN: expression('github.token'),
        RESOURCE_GROUP: expression('vars.FORGE_RESOURCE_GROUP'),
      },
      steps,
    };
  }
  return (
    '# Publish to the trusted workflow repository and pin its commit.\n' +
    toYaml({ name: 'forge-cloud-delivery', on: { workflow_call: { inputs } }, permissions: {}, jobs })
  );
};

const verifyDeliveryDefinition = async (root: string, pinned: string | undefined, mirror?: string): Promise<void> => {
  if (!pinned || !PIN.test(pinned)) throw new Error('A SHA-pinned delivery workflow is required.');
  const [full, digest] = pinned.split('@') as [string, string];
  const [owner, repo, ...parts] = full.split('/');
  const path = parts.join('/');
  let text: string;
  if (mirror) {
    const blob = git(mirror, ['show', digest + ':' + path]);
    if (!blob.ok) throw new Error('Pinned workflow object is absent from the trusted mirror.');
    text = blob.out;
  } else {
    const blob = await runCommand(
      [
        'gh',
        'api',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github.raw+json',
        'repos/' + owner + '/' + repo + '/contents/' + path + '?ref=' + digest,
      ],
      { cwd: root, timeoutMs: 30000 },
    );
    if (blob.exitCode || blob.truncated || blob.timedOut) throw new Error('Cannot read pinned delivery workflow from GitHub.');
    text = blob.stdout;
  }
  if (canonicalDelivery(parseYaml(text)) !== canonicalDelivery(parseYaml(renderCloudDeliveryWorkflow())))
    throw new Error('The pinned workflow does not implement the receipt-verifying delivery definition.');
};

// ---------------------------------------------------------------- entry point
const loadIntents = (
  repoRoot: string,
  harnessRoot: string,
  unit: string | undefined,
): { intents: Array<{ path: string; intent: CloudIntent }>; findings: Finding[] } => {
  const findings: Finding[] = [];
  const intents: Array<{ path: string; intent: CloudIntent }> = [];
  for (const p of walk(join(repoRoot, 'infra'), (r) => r.endsWith('cloud-intent.yaml'))) {
    const file = rel(repoRoot, p);
    let raw: unknown;
    try {
      raw = parseYaml(readFileSync(p, 'utf8'));
    } catch (e) {
      findings.push(cf('CLOUD_INTENT_YAML_INVALID', e instanceof Error ? e.message : String(e), 'Fix the YAML syntax.', { file }));
      continue;
    }
    const errs = schemaErrors('cloud-intent.schema.json', raw, harnessRoot);
    if (errs.length) {
      findings.push(
        ...errs
          .slice(0, 10)
          .map((e) =>
            cf('CLOUD_INTENT_SCHEMA_VIOLATION', e, 'Conform to cloud-intent.schema.json (azure ↔ bicep, aws ↔ cdk + account-region).', { file }),
          ),
      );
      continue;
    }
    const intent = raw as CloudIntent;
    if (!existsSync(join(repoRoot, intent.stack_path)))
      findings.push(
        cf('CLOUD_STACK_PATH_MISSING', `stack_path ${intent.stack_path} does not exist.`, 'Point stack_path at the IaC directory.', { file }),
      );
    if (!unit || intent.unit_id === unit) intents.push({ path: p, intent });
  }
  const seen = new Set<string>();
  for (const { intent } of intents) {
    if (seen.has(intent.unit_id))
      findings.push(cf('CLOUD_DUPLICATE_UNIT', `unit_id ${intent.unit_id} is declared twice.`, 'Give every infra unit a unique unit_id.'));
    seen.add(intent.unit_id);
  }
  return { intents, findings };
};

function validateDeployedResources(primaryId: unknown, resourceIds: unknown, changeRef: unknown): string[] | null {
  if (typeof changeRef !== 'string' || !changeRef.trim() || typeof primaryId !== 'string' ||
      !primaryId.trim() || primaryId === changeRef || !Array.isArray(resourceIds) || !resourceIds.length ||
      !resourceIds.every(id => typeof id === 'string' && id.length && id.trim() === id && id !== changeRef) ||
      new Set(resourceIds).size !== resourceIds.length) return null;
  return [...resourceIds].sort();
}

function validDeployment(receipt: CloudReceipt): receipt is CloudReceipt & {
  provider_resource_id: string; provider_resource_ids: string[]; completed_at: string;
} {
  const started = parseIsoInstant(receipt.applied_at);
  const completed = parseIsoInstant(receipt.completed_at);
  return validateDeployedResources(receipt.provider_resource_id, receipt.provider_resource_ids, receipt.provider_change_ref) !== null &&
    completed >= started && parseIsoInstant(receipt.issued_at) >= completed;
}

/** Validate the exact bytes downloaded from one Actions run, including both plan
 * receipts (synthesis and independent attestation) and every predecessor digest. */
export const validateCloudReceiptChain = (
  bodies: readonly string[],
  intent: CloudIntent,
  revision: string,
  runId: string,
  harnessRoot: string,
  now = Date.now(),
): CloudReceipt => {
  if (![3, 4].includes(bodies.length)) throw new Error('Expected synthesized, attested, preview, and optionally applied receipts.');
  if (!Number.isFinite(now)) throw new Error('Invalid verification time.');
  const receipts = bodies.map((body) => {
    const r = JSON.parse(body) as CloudReceipt;
    const issues = schemaErrors('cloud-receipt.schema.json', r, harnessRoot);
    if (canonicalizeJcs(scrubReceipt(r)) !== canonicalizeJcs(r)) throw new Error('Signed evidence contains sensitive data.');
    if (issues.length) throw new Error(issues.join(', '));
    if (
      r.provider !== intent.provider ||
      r.unit_id !== intent.unit_id ||
      r.environment !== intent.environment ||
      r.source_revision !== revision ||
      r.ci_run_id !== runId ||
      !Number.isFinite(Date.parse(r.issued_at)) ||
      Date.parse(r.issued_at) > now
    )
      throw new Error('Receipt identity or timestamp mismatch.');
    return r;
  });
  const [synth, attested, preview, applied] = receipts as [CloudReceipt, CloudReceipt, CloudReceipt, CloudReceipt?];
  const same = (a: unknown, b: unknown) => canonicalizeJcs(a) === canonicalizeJcs(b);
  if (
    synth.receipt_kind !== 'plan' ||
    synth.cloud_state !== 'SYNTHESIZED' ||
    !/^[a-f0-9]{64}$/.test(synth.intent_sha256 ?? '') ||
    !same(synth.predecessor_receipt_sha256s, []) ||
    !same({ ...synth, predecessor_receipt_sha256s: [sha256(bodies[0]!)] }, attested)
  )
    throw new Error('Unbound synthesized or attested receipt.');
  for (let i = 2; i < receipts.length; i++) {
    const r = receipts[i]!;
    if (
      !same(r.predecessor_receipt_sha256s, [sha256(bodies[i - 1]!)]) ||
      !same(r.input_artifacts, synth.input_artifacts) ||
      r.dependency_lock_sha256 !== synth.dependency_lock_sha256 || r.intent_sha256 !== synth.intent_sha256 ||
      r.attestation_sha256 !== sha256(bodies[1]!) ||
      Date.parse(r.issued_at) < Date.parse(receipts[i - 1]!.issued_at)
    )
      throw new Error('Broken predecessor or changed inputs.');
  }
  const exp = Date.parse(preview.preview_expires_at ?? ''),
    issued = Date.parse(preview.issued_at);
  if (
    preview.receipt_kind !== 'preview' ||
    preview.cloud_state !== 'PREVIEW_READY' ||
    typeof preview.has_destructive_replace !== 'boolean' ||
    !Number.isFinite(exp) ||
    exp <= issued ||
    exp - issued > 3600000 ||
    (!applied && exp <= now)
  )
    throw new Error('Unsafe or expired preview.');
  if (
    intent.provider === 'aws'
      ? !/^arn:aws(?:-us-gov|-cn)?:cloudformation:[a-z0-9-]+:[0-9]{12}:changeSet\/[^/\s]+\/[^/\s]+$/.test(preview.provider_change_ref ?? '')
      : !synth.input_artifacts.some((f) => f.path === 'template.json' && preview.provider_change_ref === 'sha256:' + f.sha256)
  )
    throw new Error('Preview is not bound to a provider change reference.');
  if (
    applied &&
    (applied.receipt_kind !== 'apply' ||
      applied.cloud_state !== 'APPLIED' ||
      applied.approval_ref !== 'github-environment:' + intent.environment + '-apply:run/' + runId ||
      applied.has_destructive_replace !== preview.has_destructive_replace ||
      applied.preview_sha256 !== preview.preview_sha256 ||
      applied.preview_expires_at !== preview.preview_expires_at ||
      applied.provider_change_ref !== preview.provider_change_ref ||
      !validDeployment(applied) ||
      parseIsoInstant(applied.applied_at) < issued ||
      parseIsoInstant(applied.applied_at) >= exp)
  )
    throw new Error('Invalid apply receipt.');
  return applied ?? preview;
};

const fetchChain = async (
  root: string,
  harness: string,
  intent: CloudIntent,
  opts: CloudOptions,
  pinned: string | undefined,
  revision: string,
): Promise<{ receipt: CloudReceipt; path: string }> => {
  const run = opts.ciRunId;
  if (!run || !/^[1-9][0-9]*$/.test(run) || !pinned || !PIN.test(pinned)) throw new Error('CI run ID and pinned signer are required.');
  const originRepo = githubRepo(root);
  const repo = opts.ciRepository ?? originRepo;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || (originRepo && repo.toLowerCase() !== originRepo.toLowerCase()))
    throw new Error('Missing or mismatched source repository.');
  const temp = mkdtempSync(join(tmpdir(), 'forge-ci-evidence-'));
  const gh = async (...args: string[]) => {
    const res = await runCommand(['gh', ...args], { cwd: temp, timeoutMs: 60000 });
    if (res.exitCode || res.truncated || res.timedOut) throw new Error('GitHub evidence verification failed.');
    return res.stdout;
  };
  try {
    const metadata = JSON.parse(await gh('api', 'repos/' + repo + '/actions/runs/' + run));
    if (
      metadata.head_sha !== revision ||
      metadata.id.toString() !== run ||
      metadata.path !== '.github/workflows/forge-cloud-deploy.yml' ||
      metadata.head_repository?.full_name?.toLowerCase() !== repo.toLowerCase() ||
      (metadata.conclusion && metadata.conclusion !== 'success')
    )
      throw new Error('CI run does not match the source.');
    const bodies: string[] = [];
    for (const stage of ['synth', 'attested', 'preview', ...(opts.ciStage === 'apply' ? ['applied'] : [])]) {
      const dir = join(temp, stage);
      await gh('run', 'download', run, '--repo', repo, '--name', 'forge-' + stage + '-' + intent.unit_id, '--dir', dir);
      const path = join(dir, (stage === 'synth' ? 'synthesized' : stage) + '.json');
      if (stage !== 'synth') {
        const [workflow, digest] = pinned.split('@') as [string, string];
        await gh(
          'attestation',
          'verify',
          path,
          '--repo',
          repo,
          '--signer-workflow',
          workflow,
          '--signer-digest',
          digest,
          '--source-digest',
          revision,
          '--deny-self-hosted-runners',
        );
      }
      bodies.push(readFileSync(path, 'utf8'));
    }
    const receipt = validateCloudReceiptChain(bodies, intent, revision, run, harness);
    if (
      opts.preview &&
      (receipt.preview_sha256 !== opts.preview.preview_sha256 ||
        receipt.provider_change_ref !== opts.preview.provider_change_ref ||
        receipt.preview_expires_at !== opts.preview.expires_at ||
        receipt.has_destructive_replace !== opts.preview.has_destructive_replace)
    )
      throw new Error('Requested preview differs from signed evidence.');
    // CI input_artifacts are relative to the synth artifact, not to the repository.
    const inputs = join(dirname(latestReceiptPath(root, intent.unit_id)), 'inputs', sha256(bodies[0]!));
    evidenceDirectory(root, inputs);
    for (const artifact of receipt.input_artifacts) {
      if (!['template.json', 'source-manifest'].includes(artifact.path)) throw new Error('Unexpected CI artifact.');
      const file = join(temp, 'synth', artifact.path);
      if (!lstatSync(file).isFile()) throw new Error('Missing CI artifact.');
      const content = readFileSync(file, 'utf8');
      if (sha256(content) !== artifact.sha256) throw new Error('Modified CI artifact.');
      writeAtomic(join(inputs, artifact.path), content);
    }
    // Preserve the exact signed bytes and their predecessor hashes.
    for (const body of bodies) writeReceipt(root, JSON.parse(body), body);
    return { receipt, path: join(dirname(latestReceiptPath(root, intent.unit_id)), receipt.receipt_kind + '-' + sha256(bodies.at(-1)!) + '.json') };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

export const planAndValidateCloud = async (repoRoot: string, harnessRoot: string, opts: CloudOptions): Promise<CloudResult> => {
  const started = performance.now();
  const cmd = `forge cloud ${opts.mode}`;
  repoRoot = realpathSync.native(repoRoot);
  const pinned = opts.attesterWorkflow ?? process.env.FORGE_CLOUD_ATTEST_WORKFLOW;
  const loaded = loadIntents(repoRoot, harnessRoot, opts.writeWorkflow ? undefined : opts.unit);
  const findings = [...loaded.findings];
  if (!loaded.intents.length && !findings.length)
    return {
      receipts: [],
      diagnostic: makeDiagnostic(
        cmd,
        'cloud-validate',
        [cf('CLOUD_NO_INTENT', 'No infra/**/cloud-intent.yaml found.', 'Declare a cloud intent per infra unit.')],
        repoRoot,
        { status: 'BLOCKED', startedAt: started },
      ),
    };
  const workflowTarget = join(repoRoot, '.github', 'workflows', 'forge-cloud-deploy.yml');
  const previousWorkflow = existsSync(workflowTarget) ? readFileSync(workflowTarget, 'utf8') : null;
  const managedWorkflow =
    previousWorkflow === null ||
    previousWorkflow.startsWith('# Generated by Forge Cloud\n') ||
    previousWorkflow.startsWith('# Generated by `forge cloud plan --write-workflow`.');
  const providers = new Set(loaded.intents.map((x) => x.intent.provider));
  findings.push(
    ...trustFindings(repoRoot, pinned),
    ...workflowFindings(repoRoot, pinned, opts.writeWorkflow && managedWorkflow ? workflowTarget : undefined),
  );
  const fail = (msg: string) => cf('CLOUD_INPUT_INVALID', msg, 'Correct the cloud inputs and retry.');
  if (opts.unit && !loaded.intents.some((x) => x.intent.unit_id === opts.unit)) findings.push(fail('Unknown cloud unit.'));
  let candidate: string | undefined;
  if (opts.writeWorkflow) {
    try {
      if (!managedWorkflow) throw new Error('Refusing to replace an unmanaged workflow.');
      candidate = renderCloudWorkflow(
        loaded.intents.map((x) => x.intent),
        pinned, new Map(loaded.intents.map(x => [x.intent.unit_id, rel(repoRoot, x.path)])),
      );
      findings.push(...inspectWorkflow(candidate, '.github/workflows/forge-cloud-deploy.yml', pinned));
    } catch (e) {
      findings.push(fail(String(e)));
    }
  }
  if ((candidate || opts.ciRunId) && !findings.some((f) => f.blocking)) {
    try {
      await verifyDeliveryDefinition(repoRoot, pinned, opts.trustedWorkflowCheckout ?? process.env.FORGE_CLOUD_WORKFLOW_CHECKOUT);
    } catch (e) {
      findings.push(fail(String(e)));
    }
  }
  let files: string[] = [];
  try {
    files = sourceFiles(repoRoot);
  } catch (e) {
    findings.push(fail(String(e)));
  }
  if (providers.has('azure') && opts.mode === 'validate') {
    const az = await azCliFinding(opts);
    if (az) findings.push(az);
  }
  const revision = gitHead(repoRoot);
  if (!revision)
    findings.push(cf('CLOUD_NO_GIT_REVISION', 'No commit exists; receipts bind to a 40-hex source_revision.', 'Commit the IaC before planning.'));
  const globalBlocking = findings.filter((x) => x.blocking);

  const receipts: CloudResult['receipts'] = [];
  for (const { path, intent } of loaded.intents) {
    const intentFile = rel(repoRoot, path);
    const unitFindings: Finding[] = [];
    try {
      safeIntent(intent);
      if (
        !files.includes(path) ||
        !files.some((f) => f.startsWith(join(repoRoot, intent.stack_path) + sep)) ||
        realpathSync.native(join(repoRoot, intent.stack_path)) !== join(repoRoot, intent.stack_path)
      )
        throw new Error('Stack and intent must be backed by regular tracked source files.');
    } catch (e) {
      unitFindings.push(fail(String(e)));
    }
    const predecessors: string[] = [];
    for (const p of intent.predecessor_units ?? []) {
      const lp = latestReceiptPath(repoRoot, p);
      if (existsSync(lp)) {
        try {
          const body = readFileSync(lp, 'utf8'),
            prior = JSON.parse(body) as CloudReceipt;
          if (
            p === intent.unit_id ||
            schemaErrors('cloud-receipt.schema.json', prior, harnessRoot).length ||
            prior.unit_id !== p ||
            prior.environment !== intent.environment ||
            prior.source_revision !== revision ||
            prior.receipt_kind !== 'plan' ||
            !['PLANNED', 'LOCAL_VALIDATED'].includes(prior.cloud_state) ||
            (opts.mode === 'validate' && prior.cloud_state !== 'LOCAL_VALIDATED') ||
            readFileSync(join(dirname(lp), 'plan-' + sha256(body) + '.json'), 'utf8') !== body
          )
            throw new Error('Invalid predecessor receipt: ' + p);
          predecessors.push(sha256(body));
        } catch (e) {
          unitFindings.push(fail(String(e)));
        }
      } else
        unitFindings.push(
          cf('CLOUD_PREDECESSOR_RECEIPT_MISSING', `Predecessor unit ${p} has no receipt.`, `Run \`forge cloud plan --unit ${p}\` first.`, {
            file: intentFile,
          }),
        );
    }
    const beforeInputs = inputArtifacts(repoRoot, path, files, []);
    const lock = dependencyLock(repoRoot, intent, files);
    if (lock.found === 0)
      unitFindings.push(
        cf(
          'CLOUD_LOCKFILE_ABSENT',
          'No dependency lock files found; lock_valid cannot be proven for apply.',
          'Commit the dependency lock for this stack.',
          { file: intentFile },
        ),
      );
    let synthResult: SynthOutcome = { state: 'ok', detail: 'not run (plan)', outputs: [] };
    if (opts.mode === 'validate' && !opts.ciRunId && !opts.preview && !globalBlocking.length && !unitFindings.some((f) => f.blocking)) {
      synthResult = await synth(repoRoot, intent);
      if (synthResult.state === 'tool-absent')
        unitFindings.push(
          cf('CLOUD_SYNTH_TOOL_ABSENT', synthResult.detail, 'Install the IaC toolchain (bicep / aws-cdk) or run validation in CI.', {
            file: intentFile,
          }),
        );
      if (synthResult.state === 'failed')
        unitFindings.push(cf('CLOUD_SYNTH_FAILED', synthResult.detail, 'Fix the template until synth and lint pass.', { file: intentFile }));
    }
    let artifacts: CloudReceipt['input_artifacts'];
    try {
      const current = inputArtifacts(repoRoot, path, sourceFiles(repoRoot), []);
      if (canonicalizeJcs(current) !== canonicalizeJcs(beforeInputs) || revision !== gitHead(repoRoot))
        throw new Error('Inputs changed during collection or synthesis.');
      artifacts = [...current, ...synthResult.outputs.map((p) => ({ path: rel(repoRoot, p), sha256: sha256File(p) }))];
    } catch (e) {
      artifacts = beforeInputs;
      unitFindings.push(fail(String(e)));
    }
    findings.push(...unitFindings);
    if (!revision) continue;
    const blocking = [...unitFindings.filter((x) => x.blocking), ...globalBlocking];
    if (opts.preview || opts.ciRunId || opts.ciStage) {
      if (!blocking.length) {
        try {
          receipts.push({ unit: intent.unit_id, ...(await fetchChain(repoRoot, harnessRoot, intent, opts, pinned, revision)) });
        } catch (e) {
          findings.push(cf('CLOUD_CI_EVIDENCE_INVALID', String(e), 'Use the signed receipts of the matching Actions run.'));
        }
      }
      continue;
    }
    const state: CloudState =
      synthResult.state === 'failed' ? 'FAILED' : blocking.length ? 'BLOCKED' : opts.mode === 'validate' ? 'LOCAL_VALIDATED' : 'PLANNED';
    const receipt: CloudReceipt = {
      schema: 'forge-cloud-receipt/v1',
      receipt_kind: 'plan',
      provider: intent.provider,
      unit_id: intent.unit_id,
      environment: intent.environment,
      source_revision: revision,
      input_artifacts: artifacts,
      dependency_lock_sha256: lock.sha,
      predecessor_receipt_sha256s: predecessors,
      cloud_state: state,
      issued_at: nowIso(),
      secrets_scrubbed: true,
    };
    if (state === 'BLOCKED' || state === 'FAILED') {
      const first = blocking[0];
      receipt.failure_reason = first ? `${first.code}: ${first.message}`.slice(0, 512) : 'UNSPECIFIED';
    }
    const clean = scrubReceipt(receipt);
    const errs = schemaErrors('cloud-receipt.schema.json', clean, harnessRoot);
    if (errs.length) {
      findings.push(...errs.map((e) => cf('CLOUD_RECEIPT_SCHEMA_VIOLATION', e, 'This is a Forge defect; the receipt was not written.')));
      continue;
    }
    receipts.push({ unit: intent.unit_id, path: writeReceipt(repoRoot, clean), receipt: clean });
  }

  let workflowPath: string | undefined;
  if (candidate && !findings.some((f) => f.blocking) && loaded.intents.length) {
    const current = existsSync(workflowTarget) ? readFileSync(workflowTarget, 'utf8') : null;
    if (current !== previousWorkflow) findings.push(fail('Cloud workflow changed during validation.'));
    else {
      evidenceDirectory(repoRoot, dirname(workflowTarget));
      writeAtomic(workflowTarget, candidate);
      workflowPath = workflowTarget;
    }
  }
  const blockingAll = findings.filter((x) => x.blocking);
  const status: DiagStatus = blockingAll.some((x) => ENV_CODES.has(x.code)) ? 'BLOCKED' : blockingAll.length ? 'FAIL' : 'PASS';
  const first = receipts[0];
  const extra: Partial<Diagnostic> = first ? { evidence_path: rel(repoRoot, first.path), evidence_sha256: sha256File(first.path) } : {};
  return { receipts, workflowPath, diagnostic: makeDiagnostic(cmd, 'cloud-validate', findings, repoRoot, { status, startedAt: started, extra }) };
};

export type CloudStage = 'preview' | 'apply' | 'observe' | 'verify';
export interface CloudStageOptions {
  unit?: string;
  ciRunId?: string;
  ciStage?: 'preview' | 'apply';
  attesterWorkflow?: string;
  ciRepository?: string;
  trustedWorkflowCheckout?: string;
  approvalRef?: string;
  approvedBy?: string;
  observerCommand?: string;
  observationFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Lists the Actions run's environment approvals; defaults to the GitHub API through gh. */
  fetchApprovals?: (repository: string, runId: string) => Promise<unknown>;
}

type LocalReceipt = { receipt?: CloudReceipt; path?: string; problems: Array<[string, string]> };

/** The latest receipt must be an anchored, schema-valid record of this unit at the current revision and inputs. */
const localReceipt = (root: string, harness: string, intent: CloudIntent): LocalReceipt => {
  const latest = latestReceiptPath(root, intent.unit_id);
  if (!existsSync(latest)) return { problems: [['CLOUD_RECEIPT_MISSING', `No receipt for ${intent.unit_id}.`]] };
  const body = readFileSync(latest, 'utf8');
  let receipt: CloudReceipt;
  try { receipt = JSON.parse(body) as CloudReceipt; } catch { return { problems: [['CLOUD_RECEIPT_INVALID', `${intent.unit_id} has an unreadable receipt.`]] }; }
  if (!receipt || !['preview', 'apply', 'plan', 'observation'].includes(receipt.receipt_kind)) {
    return { problems: [['CLOUD_RECEIPT_INVALID', 'Invalid cloud receipt kind.']] };
  }
  const path = join(dirname(latest), receipt.receipt_kind + '-' + sha256(body) + '.json');
  const problems: Array<[string, string]> = [];
  if (schemaErrors('cloud-receipt.schema.json', receipt, harness).length || receipt.provider !== intent.provider ||
      receipt.unit_id !== intent.unit_id || receipt.environment !== intent.environment) problems.push(['CLOUD_RECEIPT_INVALID', `${intent.unit_id} receipt does not match its intent.`]);
  if (!existsSync(path) || readFileSync(path, 'utf8') !== body) problems.push(['CLOUD_RECEIPT_UNANCHORED', `${intent.unit_id} latest receipt has no immutable copy.`]);
  if (receipt.source_revision !== gitHead(root)) problems.push(['CLOUD_RECEIPT_STALE', `${intent.unit_id} receipt was issued for another revision.`]);
  return { receipt, path, problems };
};

// Check bytes inside the CI synth bundle and reproduce the trusted job's sorted lock inventory.
const checkCloudInputs = (root: string, intentFile: string, receipt: CloudReceipt, inputs: string): void => {
  if (receipt.input_artifacts.length !== 2 || new Set(receipt.input_artifacts.map(a => a.path)).size !== 2 || receipt.intent_sha256 !== sha256File(intentFile)) throw new Error('Changed cloud intent.');
  for (const artifact of receipt.input_artifacts) {
    if (!['template.json', 'source-manifest'].includes(artifact.path)) throw new Error('Unexpected CI artifact.');
    const path = join(inputs, artifact.path);
    if (realpathSync.native(path) !== path || !lstatSync(path).isFile() || sha256File(path) !== artifact.sha256)
      throw new Error('Missing or modified CI artifact: ' + artifact.path);
  }
  const files = sourceFiles(root);
  const locks = files.filter(p => LOCKFILES.some(name => basename(p) === name));
  const inventory = locks.map(p => sha256File(p) + ' ' + rel(root, p) + '\0').join('');
  if (!locks.length || sha256(inventory) !== receipt.dependency_lock_sha256) throw new Error('Changed dependency locks.');
};

const verifyLocalChain = async (root: string, harness: string, intent: CloudIntent, intentFile: string, path: string,
  revision: string, repository: string, runId: string, signer: string | undefined, now: number, applied = false): Promise<CloudReceipt> => {
  if (!signer || !PIN.test(signer)) throw new Error('A pinned signer is required.');
  const dir = dirname(path);
  const head = readFileSync(path, 'utf8');
  if (basename(path) !== (applied ? 'apply-' : 'preview-') + sha256(head) + '.json') throw new Error('Modified immutable receipt.');
  const parent = (body: string, kind: string): string => {
    const hashes = JSON.parse(body).predecessor_receipt_sha256s;
    if (!Array.isArray(hashes) || hashes.length !== 1 || !/^[a-f0-9]{64}$/.test(hashes[0])) throw new Error('Missing receipt predecessor.');
    const bytes = readFileSync(join(dir, kind + '-' + hashes[0] + '.json'), 'utf8');
    if (sha256(bytes) !== hashes[0]) throw new Error('Modified receipt predecessor.');
    return bytes;
  };
  const previewBody = applied ? parent(head, 'preview') : head;
  const attested = parent(previewBody, 'plan'), synthesized = parent(attested, 'plan');
  const bodies = [synthesized, attested, previewBody, ...(applied ? [head] : [])];
  const verified = validateCloudReceiptChain(bodies, intent, revision, runId, harness, now);
  const inputs = join(dir, 'inputs', sha256(synthesized));
  checkCloudInputs(root, intentFile, verified, inputs);
  // Verify the exact bytes parsed above with the same signature policy as CI import.
  const temp = mkdtempSync(join(tmpdir(), 'forge-preview-signatures-'));
  const [workflow, digest] = signer.split('@');
  try {
    const subjects = new Map([['attested', attested], ['preview', previewBody]]);
    if (applied) subjects.set('applied', head);
    for (const [kind, body] of subjects) {
      const subject = join(temp, kind + '.json');
      writeFileSync(subject, body);
      const result = await runCommand(['gh', 'attestation', 'verify', subject, '--repo', repository, '--signer-workflow', workflow!,
        '--signer-digest', digest!, '--source-digest', revision, '--deny-self-hosted-runners'], { cwd: temp, timeoutMs: 60_000 });
      if (result.exitCode || result.timedOut || result.truncated) throw new Error('Invalid ' + kind + ' signature.');
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return verified;
};

const githubApprovals = async (repository: string, runId: string): Promise<unknown> => {
  const res = await runCommand(['gh', 'api', 'repos/' + repository + '/actions/runs/' + runId + '/approvals'], { cwd: tmpdir(), timeoutMs: 60000 });
  if (res.exitCode || res.timedOut || res.truncated) return [];
  try { return JSON.parse(res.stdout); } catch { return []; }
};

const hasApproval = (raw: unknown, environment: string, approver: string, preview: CloudReceipt): boolean => {
  if (!Array.isArray(raw)) return false;
  return raw.some(a => {
    if (a?.state !== 'approved' || a.user?.login !== approver || a.user?.type !== 'User' ||
      !Array.isArray(a.environments) || !a.environments.some((e: {name?: string}) => e?.name === environment)) return false;
    try {
      const binding = JSON.parse(a.comment);
      return binding.target_sha === preview.source_revision && binding.preview_sha256 === preview.preview_sha256 &&
        (!preview.has_destructive_replace || binding.approve_destructive === true);
    } catch { return false; }
  });
};

const providerObservation = async (root: string, intent: CloudIntent, receipt: CloudReceipt,
  opts: CloudStageOptions, verify: boolean): Promise<'UNKNOWN' | 'IN_SYNC' | 'DRIFTED' | 'CONTRACT_FAILED'> => {
  if (!validDeployment(receipt)) return 'UNKNOWN';
  const request = { unit_id: intent.unit_id, environment: intent.environment, provider: intent.provider,
    provider_resource_id: receipt.provider_resource_id, provider_resource_ids: receipt.provider_resource_ids,
    source_revision: receipt.source_revision, preview_sha256: receipt.preview_sha256,
    applied_at: receipt.applied_at, completed_at: receipt.completed_at };
  let observation: Obj;
  try {
    if (!!opts.observerCommand === !!opts.observationFile) return 'UNKNOWN';
    if (opts.observerCommand) {
      const result = await runCommand(tokenize(opts.observerCommand), { cwd: root, input: JSON.stringify(request), timeoutMs: 15_000 });
      if (result.exitCode || result.timedOut || result.truncated) return 'UNKNOWN';
      observation = record(JSON.parse(result.stdout));
    } else {
      const signed = authenticatedReceipt(root, 'cloud-observer', resolve(root, opts.observationFile!));
      if (!signed) return 'UNKNOWN';
      observation = signed.payload;
    }
    const issued = parseIsoInstant(observation.observed_at);
    const now = opts.now ?? Date.now();
    const ids = validateDeployedResources(observation.provider_resource_id, observation.provider_resource_ids, receipt.provider_change_ref);
    const expected = [...receipt.provider_resource_ids].sort();
    if (!Number.isFinite(issued) || issued > now || now - issued > 300_000 ||
        !(issued >= parseIsoInstant(receipt.completed_at)) || verify && !(issued >= parseIsoInstant(receipt.issued_at)) ||
        observation.provider_resource_id !== receipt.provider_resource_id || !ids ||
        ids.length !== expected.length || !ids.every((id, i) => id === expected[i]) ||
        !receipt.preview_sha256 || observation.preview_sha256 !== receipt.preview_sha256 ||
        observation.source_revision !== receipt.source_revision || receipt.source_revision !== gitHead(root)) return 'UNKNOWN';
    const stacks = intent.provider === 'aws' ? ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'] : ['Succeeded', 'SUCCEEDED'];
    if (observation.unit_id !== intent.unit_id || observation.environment !== intent.environment ||
        !Array.isArray(observation.in_progress_operations) || observation.in_progress_operations.length ||
        !stacks.includes(String(observation.stack_status))) return 'UNKNOWN';
    if (observation.drift_status === 'DRIFTED' || observation.resource_health === 'UNHEALTHY') return 'DRIFTED';
    if (observation.drift_status !== 'IN_SYNC' || observation.resource_health !== 'HEALTHY') return 'UNKNOWN';
    if (verify && observation.contract_outputs_verified !== true) return 'CONTRACT_FAILED';
    return 'IN_SYNC';
  } catch { return 'UNKNOWN'; }
};

/** Import signed CI evidence, authorize an approved preview, or observe provider state. */
export const runCloudStage = async (repoRoot: string, harnessRoot: string, stage: CloudStage, opts: CloudStageOptions = {}): Promise<CloudResult> => {
  const started = performance.now();
  repoRoot = realpathSync.native(repoRoot);
  const cmd = 'forge cloud ' + stage;
  const now = opts.now ?? Date.now();
  const done = (findings: Finding[], status?: DiagStatus, receipts: CloudResult['receipts'] = []): CloudResult =>
    ({ receipts, diagnostic: makeDiagnostic(cmd, 'cloud-validate', findings, repoRoot, { status, startedAt: started }) });
  if ((stage === 'preview' || stage === 'verify') && opts.ciRunId) {
    const imported = await planAndValidateCloud(repoRoot, harnessRoot, { mode: 'validate', unit: opts.unit, ciRunId: opts.ciRunId,
      ciStage: stage === 'preview' ? 'preview' : 'apply', attesterWorkflow: opts.attesterWorkflow,
      ciRepository: opts.ciRepository, trustedWorkflowCheckout: opts.trustedWorkflowCheckout });
    if (stage === 'preview' || imported.diagnostic.exit_code !== 0) return { ...imported, diagnostic: { ...imported.diagnostic, command: cmd } };
  }
  if (stage === 'preview') {
    return done([cf('CLOUD_PREVIEW_REQUIRES_CI', 'Provider previews are created only by the <env>-preview CI job.',
      'Run the delivery workflow, then import its signed preview with --ci-run-id.')], 'BLOCKED');
  }
  const loaded = loadIntents(repoRoot, harnessRoot, opts.unit);
  if (loaded.findings.length) return done(loaded.findings);
  if (!loaded.intents.length) return done([cf('CLOUD_NO_INTENT', 'No matching infra/**/cloud-intent.yaml found.', 'Declare a cloud intent per infra unit.')], 'BLOCKED');
  const locals = loaded.intents.map(({ intent, path: intentFile }) => {
    const evidence: LocalReceipt = localReceipt(repoRoot, harnessRoot, intent);
    return { intent, intentFile, ...evidence };
  });
  const receipts = locals.flatMap(l => l.receipt ? [{ unit: l.intent.unit_id, path: l.path!, receipt: l.receipt }] : []);
  if (stage === 'apply') {
    const env = opts.env ?? process.env;
    const reasons: string[] = [];
    if (locals.length !== 1) reasons.push('Select exactly one unit with --unit.');
    const [{ intent, intentFile, receipt, path, problems }] = locals;
    const runId = env.GITHUB_RUN_ID ?? '';
    const environment = intent.environment + '-apply';
    const ci = env.GITHUB_ACTIONS === 'true' && /^[1-9][0-9]*$/.test(runId) && env.FORGE_CLOUD_ENVIRONMENT === environment &&
      (!opts.ciRunId || opts.ciRunId === runId);
    if (!ci) reasons.push(`Apply is authorized only inside the ${environment} CI environment.`);
    if (!receipt || problems.length || receipt.receipt_kind !== 'preview' || receipt.cloud_state !== 'PREVIEW_READY' ||
        !receipt.provider_change_ref || !(Date.parse(receipt.preview_expires_at ?? '') > now)) {
      reasons.push('A current, unexpired PREVIEW_READY receipt for this revision is required.');
    }
    const approvalRef = 'github-environment:' + environment + ':run/' + runId;
    const approver = opts.approvedBy?.trim() ?? '';
    if (opts.approvalRef !== approvalRef || !isHumanApprover(approver)) {
      reasons.push(`A human approval of ${environment} for this run is required (--approval-ref ${approvalRef} --approved-by LOGIN).`);
    } else if (ci && !reasons.length && receipt && path) {
      try {
        const repository = env.GITHUB_REPOSITORY ?? '';
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || (opts.ciRepository && opts.ciRepository !== repository) ||
            (githubRepo(repoRoot) && githubRepo(repoRoot) !== repository) || env.GITHUB_SHA !== receipt.source_revision)
          throw new Error('Mismatched CI repository or target commit.');
        const preview = await verifyLocalChain(repoRoot, harnessRoot, intent, intentFile, path, receipt.source_revision, repository,
          runId, opts.attesterWorkflow ?? env.FORGE_CLOUD_ATTEST_WORKFLOW, now);
        const approvals = await (opts.fetchApprovals ?? githubApprovals)(repository, runId);
        if (!hasApproval(approvals, environment, approver, preview)) throw new Error('No human approval binding this commit and preview.');
        if (Date.parse(preview.preview_expires_at!) <= (opts.now ?? Date.now())) throw new Error('Preview expired during verification.');
      } catch (error) { reasons.push(String(error)); }
    }
    if (reasons.length) {
      return done([cf('IRREVERSIBLE_BOUNDARY_PAUSE', reasons.join(' '),
        'Stop here: cloud apply is a one-way door that only the protected CI apply job may cross.', { blocking: true })], 'BLOCKED', receipts);
    }
    return { ...done([], 'PASS', receipts), apply_authorization: { unit_id: intent.unit_id, environment, provider_change_ref: receipt!.provider_change_ref!,
      preview_sha256: receipt!.preview_sha256, approval_ref: approvalRef, approved_by: approver, ci_run_id: runId } };
  }
  const findings: Finding[] = [];
  const observations: NonNullable<CloudResult['observations']> = [];
  let unknown = false;
  for (const { intent, intentFile, receipt, path, problems } of locals) {
    if (!receipt || receipt.receipt_kind !== 'apply' || receipt.cloud_state !== 'APPLIED' || !path || problems.length) {
      if (stage === 'observe') {
        unknown = true;
        observations.push({ unit_id: intent.unit_id, environment: intent.environment, state: 'UNKNOWN' });
        findings.push(cf('CLOUD_STATE_UNKNOWN', 'Missing or invalid applied receipt for ' + intent.unit_id, 'Import the current apply receipt.'));
      } else {
        for (const [code, message] of problems) findings.push(cf(code, message, 'Import signed apply evidence.'));
        if (receipt?.receipt_kind !== 'apply' || receipt.cloud_state !== 'APPLIED')
          findings.push(cf('CLOUD_NOT_APPLIED', intent.unit_id + ' has no completed apply receipt.', 'Complete the protected apply job.'));
      }
      continue;
    }
    let applied: CloudReceipt;
    try {
      const env = opts.env ?? process.env;
      const repository = opts.ciRepository ?? githubRepo(repoRoot) ?? env.GITHUB_REPOSITORY;
      if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('Missing evidence repository.');
      applied = await verifyLocalChain(repoRoot, harnessRoot, intent, intentFile, path, receipt.source_revision, repository, receipt.ci_run_id!,
        opts.attesterWorkflow ?? env.FORGE_CLOUD_ATTEST_WORKFLOW, now, true);
    } catch (e) {
      if (stage === 'observe') {
        unknown = true;
        observations.push({ unit_id: intent.unit_id, environment: intent.environment, state: 'UNKNOWN' });
      }
      findings.push(cf(stage === 'observe' ? 'CLOUD_STATE_UNKNOWN' : 'CLOUD_RECEIPT_INVALID', String(e),
        'Import complete signed evidence for this deployment.'));
      continue;
    }
    const state = await providerObservation(repoRoot, intent, applied, opts, stage === 'verify');
    observations.push({ unit_id: intent.unit_id, environment: intent.environment, state: state === 'CONTRACT_FAILED' ? 'IN_SYNC' : state });
    if (state === 'UNKNOWN') {
      unknown = true;
      findings.push(cf('CLOUD_STATE_UNKNOWN', 'Provider state is unavailable or unsettled for ' + intent.unit_id + '.',
        'Supply --observer-cmd or a fresh signed --observation-file.'));
    } else if (state !== 'IN_SYNC') {
      findings.push(cf('CLOUD_' + state, 'Provider verification failed for ' + intent.unit_id + '.', 'Check resource health, drift, and contract outputs.'));
    }
  }
  return { ...done(findings, unknown ? stage === 'verify' ? 'FAIL' : 'UNKNOWN' : undefined, receipts), observations };
};
