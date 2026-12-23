import type { WorkflowRun } from '../contracts.ts';
import { principlesFor, principlesForRun, type DeliveredPrinciples } from './principles.ts';

type Kind = WorkflowRun['change_kind'];
export const workflows = ['bugfix','feature','refactor','deprecation','hotfix','perf','docs','land','resume','recover','readonly','stop','none'] as const;
type Workflow = typeof workflows[number];
export type Stack = 'typescript' | 'web' | 'python' | 'go' | 'rust' | 'scripts';
type Change = Pick<WorkflowRun, 'change_id' | 'change_kind' | 'state' |'consecutive_same_gate_failures' | 'last_failed_gate_id'>;
export interface RoutePath {
  path: string;
  stacks: Stack[];
  nearest: Stack[];
  besideTla: boolean;
}
interface RouteInput {
  request: string;
  workflow: Workflow;
  paths: RoutePath[];
  stacks: Stack[];
  changes: Change[];
}
interface Reason {
  signal: 'ledger' | 'stop' | 'path' | 'stack';
  match: string;
  chose: string;
}
export interface RouteResult {
  requested_workflow: Workflow;
  workflow: Workflow;
  change_kind: Kind | null;
  skills: {name: string; path: string}[];
  principles: DeliveredPrinciples;
  stacks: Stack[];
  reasons: Reason[];
  alternatives: string[];
  question: string | null;
  next_command: string | null;
  status: 'OK' | 'NEEDS_SCOPE' | 'STOP';
  exitCode: 0 | 2;
}

const signals = {
  changeId: /\bCHG-\d{3,}\b/g,
  clauses: /[。\n]|[;；](?!\s*(?:on|against|in)\b)|\b(?:and (?:then )?|then )(?=(?:deploy|release|merge|apply|write|delete|run|push|execute|kubectl|helm|terraform)\b)|してから|その後|して[、,]\s*/i,
  implementation: /\bupdate\b.{0,60}\b(?:scripts?|pipeline|workflow|docs?)\b|\b(?:write|implement|build|create|add|fix|test|refactor)\b.{0,100}\b(?:script|code|tool|handler|command|workflow|test|support|automation|pipeline|function|button|guard|docs?)s?\b|(?:用の?|する)(?:コード|スクリプト|機能|テスト|仕組み|処理|コマンド|手順|ボタン)|(?:実装|自動化|テスト|スクリプト)(?:を|の|して)|デプロイ(?:用の?)?(?:スクリプト|コード)|コードを(?:実装|追加|書いて|修正)|\b(?:do not|don't|never)\s+(?:deploy|merge|apply|write|delete|run|execute)|しないで|せずに|しないこと/i,
  stop: [
    /\bmerge\b(?!\s+sort\b).{0,80}\b(?:main|master|trunk|develop|shared|default|release|production)\b|\bmerge\s+(?:this |the )?(?:pr|pull request)\b(?!\s+template)|(?:\b(?:main|master|trunk|develop|PR)\b|共有|メイン|デフォルト|本番).{0,40}マージ(?!ソート)/i,
    /\b(?:deploy|release|publish|ship|push|roll out)\b.{0,60}\b(?:prod(?:uction)?|live)\b|\b(?:production|prod) deploy(?:ment)?\b(?! (?:script|code|pipeline|tool))|本番.{0,32}(?:デプロイ|リリース|反映|公開|配信)/i,
    /\b(?:cloud|terraform|tofu|pulumi)\s+apply\b|\b(?:cdk|bicep) deploy\b|\bapply\b.{0,40}\b(?:cloud|terraform|infrastructure|aws|azure)\b|(?:クラウド|インフラ|\b(?:AWS|Azure|Terraform)\b).{0,30}(?:適用|反映|デプロイ)/i,
  ],
  production: /\b(?:prod(?:uction)?|live)\b|本番/i,
  productionActions: [
    /\b(?:kubectl\s+apply|helm\s+upgrade)\b/i,
    /\b(?:delete|remove|destroy|drop)\b.{0,65}\b(?:storage|buckets?|volumes?|blobs?|disks?|s3)\b|(?:ストレージ|バケット|ボリューム|ディスク|S3).{0,25}(?:削除|消し|破棄)/i,
    /\b(?:run|execute)\b.{0,60}\b(?:UPDATE|DELETE|INSERT)\b|\b(?:UPDATE|DELETE|INSERT)\b.{0,100}(?:実行|流し|適用)|本番.{0,40}\b(?:UPDATE|DELETE|INSERT)\b/i,
    /\b(?:write|insert|delete|drop|update|truncate|alter|migrate|apply)\b.{0,80}\b(?:db|database|sql|rows?|tables?|migrations?)\b|\b(?:db|database)\b.{0,45}\b(?:write|insert|delete|drop|update|truncate|migrate)\b|\b(?:apply|run|execute|drop|truncate)\b.{0,35}\b(?:sql|migrations?|table)\b/i,
    /(?:\b(?:DB|SQL)\b|データベース|テーブル|データ|マイグレーション).{0,35}(?:書き込|書込|書き換|書換|挿入|削除|更新|投入|変更|追加|適用)|(?:SQL|マイグレーション)を実行/i,
  ],
  docs: /(?:^|\/)(?:docs?|documentation)\//i,
  prose: /\.(?:mdx?|rst|adoc)$|(?:^|\/)(?:readme|changelog|license)$|(?:^|\/)\.github\/(?:issue_template\/[^/]+\.ya?ml|pull_request_template)$|(?:^|\/)(?:docs?|documentation)\/.*\.(?:png|jpe?g|gif|webp|svg|pdf)$/i,
  domain: {
    'forge-sql': /\.sql$|(?:^|\/)(?:db|migrations)\//i,
    'forge-cloud-azure': /\.bicep(?:param)?$|(?:^|\/)bicepconfig\.json$|(?:^|\/)infra\/azure\//i,
    'forge-cloud-aws': /(?:^|\/)(?:cdk(?:[./_-]|$)|[^/]*[-_.]cdk[./_-]|[^/]+-stack\.(?:[cm]?[jt]s|py)$)|(?:^|\/)infra\/aws\//i,
    'forge-domain': /\.(?:tla|lean)$|(?:^|\/)domain\//i,
  },
  cfg: /\.cfg$/i,
  scripts: /\.(?:sh|bash|bats|ps1|psm1|psd1)$|(?:^|\/)\.github\/workflows\/|(?:^|\/)action\.ya?ml$/i,
};

const stackOrder: Stack[] = ['typescript','web','python','go','rust','scripts'];
const skill = (name: string) => ({ name, path: `.agents/skills/${name}/SKILL.md` });

export function selectRoute({request, workflow: requested, paths, stacks, changes}: RouteInput): RouteResult {
  const reasons: Reason[] = [];
  const result: RouteResult = {requested_workflow:requested, workflow:requested, change_kind:null, skills:[], principles:[], stacks:[], reasons,
    alternatives:[], question:null, next_command:null, status:'OK', exitCode:0};
  if (requested === 'readonly' || requested === 'none') return result;
  if (requested === 'stop') return {...result, status:'STOP', exitCode:2};

  let resumed: Change | undefined;
  const waiting = changes.filter(c => (c.consecutive_same_gate_failures ?? 0) >= 2);
  const workflow = waiting.length ? 'recover' : requested;
  result.workflow = workflow;
  if (workflow === 'resume' || workflow === 'recover') {
    const candidates = waiting.length ? waiting : changes;
    const ids = request.toUpperCase().match(signals.changeId);
    const matches = ids ? candidates.filter(c => ids.includes(c.change_id)) : candidates;
    const alternatives = (matches.length ? matches : candidates).map(c => c.change_id);
    const match = (waiting.length ? 'PREMISE_ATTACK_REQUIRED ' : '') + (alternatives.join(', ') || 'No open changes');
    reasons.push({signal:'ledger',match,chose:workflow});
    if (matches.length !== 1) return {...result, status:'NEEDS_SCOPE', exitCode:2, alternatives,
      question:/[ぁ-んァ-ヶ一-龠]/.test(request) ? 'どの変更を対象にしますか？' : 'Which open change should I use?'};
    const [change] = matches;
    const gate = change.last_failed_gate_id?.match(/^[a-z0-9_.-]+$/i)?.[0] ?? '"GATE"';
    result.change_kind = change.change_kind;
    if (workflow === 'resume') resumed = change;
    result.next_command = workflow === 'recover'
      ? `forge diagnose "SYMPTOM" --attack-premise --change ${change.change_id} --gate ${gate} --premise "PREMISE" --probe "PROBE"`
      : 'forge overdrive --resume ' + change.change_id;
  }
  if (!waiting.length) {
    const stop = request.split(signals.clauses).find(part => !signals.implementation.test(part) &&
      (signals.stop.some(p => p.test(part)) || (signals.production.test(part) && signals.productionActions.some(p => p.test(part)))));
    if (stop) return {...result, workflow:'stop', status:'STOP', exitCode:2, change_kind:null, next_command:null,
      reasons:[{signal:'stop',match:stop.trim(),chose:'stop'}]};
  }

  result.principles = resumed ? principlesForRun(resumed) : principlesFor(workflow);
  const touched = new Set<Stack>();
  result.skills.push(skill('forge-workflow'));
  if (workflow === 'land') {
    result.skills.push(skill('forge-land'));
    result.next_command = 'forge ship --dry-run';
  } else if (workflow !== 'resume' && workflow !== 'recover') {
    result.change_kind = workflow === 'perf' ? 'refactor' : workflow === 'docs' ? 'spec-amendment' : workflow;
    result.next_command = workflow === 'hotfix'
      ? 'forge hotfix start "INCIDENT" --goal "GOAL" --commander "COMMANDER" --severity "SEVERITY" --check "CHECK"'
      : `forge change "GOAL" --kind ${result.change_kind} --check "CHECK"`;
    const code = ({path, stacks: direct, besideTla}: RouteInput['paths'][number]) => !signals.prose.test(path) &&
      (!signals.docs.test(path) || direct.length || besideTla || signals.scripts.test(path) || Object.values(signals.domain).some(p => p.test(path)));
    if (workflow === 'docs' && !paths.some(code)) return result;
    result.skills.push(skill('forge-gate'));
    if (!paths.length) for (const stack of stacks) touched.add(stack);
  }

  const domains = new Set<string>();
  for (const {path, stacks: direct, nearest, besideTla} of paths) {
    const matches = Object.entries(signals.domain).filter(([,pattern]) => pattern.test(path)).map(([name]) => name);
    if (besideTla && signals.cfg.test(path)) matches.push('forge-domain');
    for (const name of matches) {
      domains.add(name);
      reasons.push({signal:'path',match:path,chose:name});
    }
    const explicit = signals.scripts.test(path) ? [...direct, 'scripts' as const] : direct;
    const detected = explicit.length || matches.length || signals.docs.test(path) || signals.prose.test(path) ? explicit : nearest;
    for (const stack of detected) {
      touched.add(stack);
      reasons.push({signal:'path', match:path, chose:'forge-verify-' + stack});
    }
  }
  result.stacks = stackOrder.filter(id => touched.has(id));
  for (const [index, stack] of result.stacks.entries()) {
    const name = 'forge-verify-' + stack;
    if (!paths.length && index >= 3) result.alternatives.push(name);
    else {
      result.skills.push(skill(name));
      if (!paths.length) reasons.push({signal:'stack',match:stack,chose:name});
    }
  }
  for (const name of Object.keys(signals.domain)) if (domains.has(name)) result.skills.push(skill(name));
  return result;
}
