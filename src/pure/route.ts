import type { WorkflowRun } from '../contracts.ts';

type Kind = WorkflowRun['change_kind'];
type Workflow = Exclude<Kind, 'spec-amendment'> | 'perf' | 'docs' | 'land' | 'resume' | 'recover' | 'readonly' | 'stop' | 'none';
export type Stack = 'typescript' | 'web' | 'python' | 'go' | 'rust' | 'scripts';
type Change = Pick<WorkflowRun, 'change_id' | 'change_kind' | 'consecutive_same_gate_failures' | 'last_failed_gate_id'>;
export interface RoutePath {
  path: string;
  stacks: Stack[];
  nearest: Stack[];
  besideTla: boolean;
}
interface RouteInput {
  request: string;
  paths: RoutePath[];
  stacks: Stack[];
  changes: Change[];
}
interface Reason {
  signal: 'ledger' | 'stop' | 'path' | 'text' | 'stack';
  match: string;
  chose: string;
}
export interface RouteResult {
  workflow: Workflow;
  change_kind: Kind | null;
  skills: {name: string; path: string}[];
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
  clauses: /[。;；\n]|\b(?:and (?:then )?|then )(?=(?:deploy|release|merge|apply|write|delete|run|push)\b)|してから|その後/i,
  resume: /\b(?:continue|resume|pick up|carry on)\b|再開|続き|続け|継続/i,
  outside: /\b(?:weather|forecast|poem|haiku|recipe|joke|horoscope|itinerary|limerick|song|capital of|dinner|vacation|book (?:a |my )?(?:flight|hotel)|translate (?:this|the following))\b|天気|天候|献立|レシピ|俳句|短歌|旅行(?:プラン|計画)|夕食|晩ご飯|おすすめの店|小説|詩を|雑談|なぞなぞ/i,
  software: /\b(?:api|widget|app|code|software|component|script|tests?|website|function|plugin|module|library|service|bot|feature)\b|アプリ|機能|実装|コード|画面|スクリプト|テスト/i,
  question: /[?？]\s*$|^(?:how|why|what|when|where|which|who|is|are|does|do (?:i|we|you)|should|could we|can i)\b|\b(?:explain|describe|summarize|(?<!for )review|investigate|inspect|analyze|read[ -]only|walk me through|tell me|show me|how to)\b|説明して|解説|教えて|とは|どうやって|なぜ|どこ|何ですか|仕組みを知りたい|調べて|調査して|レビューして|まとめて|読み取り専用|確認だけ|変更せず|変更しないで|できますか|しているか|について知りたい/i,
  implementation: /\b(?:write|implement|build|create|add|fix|test|refactor|update)\b.{0,100}\b(?:script|code|tool|handler|command|workflow|test|support|automation|pipeline|function|button|guard|docs?)s?\b|(?:用の?|する)(?:コード|スクリプト|機能|テスト|仕組み|処理|コマンド|手順|ボタン)|(?:実装|自動化|テスト|スクリプト)(?:を|の|して)|コードを(?:実装|追加|書いて|修正)|\b(?:do not|don't|never)\s+(?:deploy|merge|apply|write)|しないで|せずに/i,
  stop: [
    /\bmerge\b(?!\s+sort\b).{0,80}\b(?:main|master|trunk|develop|shared|default|release|production)\b|\bmerge\s+(?:this |the )?(?:pr|pull request)\b(?!\s+template)|(?:\b(?:main|master|trunk|develop|PR)\b|共有|メイン|デフォルト|本番).{0,40}マージ(?!ソート)/i,
    /\b(?:deploy|release|publish|ship|push|roll out)\b.{0,60}\b(?:prod(?:uction)?|live)\b|\b(?:production|prod) deploy(?:ment)?\b(?! (?:script|code|pipeline|tool))|本番.{0,32}(?:デプロイ|リリース|反映|公開|配信)/i,
    /\b(?:write|insert|delete|drop|update|truncate|alter|migrate|run|apply)\b.{0,65}\b(?:live|prod(?:uction)?)\b.{0,30}\b(?:db|database|sql|rows?|tables?|migrations?)\b|\b(?:live|prod(?:uction)?) (?:db|database)\b.{0,45}\b(?:write|insert|delete|drop|update|truncate|migrate)\b|\b(?:apply|run|execute|drop|truncate)\b.{0,35}\b(?:sql|migrations?|table)\b.{0,35}\b(?:live|prod(?:uction)?)\b|本番.{0,20}(?:\b(?:DB|SQL)\b|データベース|テーブル|データ|マイグレーション).{0,35}(?:書き込|書込|書き換|書換|挿入|削除|更新|投入|実行|変更|追加|適用)/i,
    /\b(?:cloud|terraform|tofu|pulumi)\s+apply\b|\b(?:cdk|bicep) deploy\b|\bapply\b.{0,40}\b(?:cloud|terraform|infrastructure|aws|azure)\b|(?:クラウド|インフラ|\b(?:AWS|Azure|Terraform)\b).{0,30}(?:適用|反映|デプロイ)/i,
  ],
  docs: /(?:^|\/)(?:docs?|documentation)\/|\.(?:mdx?|rst|adoc)$|(?:^|\/)(?:readme|changelog|license)$/i,
  domain: {
    'forge-sql': /\.sql$|(?:^|\/)(?:db|migrations)\//i,
    'forge-cloud-azure': /\.bicep(?:param)?$/i,
    'forge-cloud-aws': /(?:^|\/)(?:cdk(?:[./_-]|$)|[^/]*[-_.]cdk[./_-]|[^/]+-stack\.(?:[cm]?[jt]s|py)$)|(?:^|\/)infra\/aws\//i,
    'forge-domain': /\.(?:tla|lean)$|(?:^|\/)domain\//i,
  },
  cfg: /\.cfg$/i,
  scripts: /\.(?:sh|bash|ps1|psm1)$|(?:^|\/)\.github\/workflows\//i,
  // Specific goals win over incidental verbs (for example, "fix an outage").
  text: {
    hotfix: /\b(?:hot[ -]?fix|sev[ -]?[01]|p0|emergency patch|outage|production incident)\b|緊急(?:対応|修正|パッチ)|本番障害|ホットフィックス|至急復旧/i,
    docs: /\b(?:docs?|documentation|readme|changelog|release notes|(?:pr|pull request) template)\b|ドキュメント|手順書|説明書|仕様書|\bPR\s*テンプレート|リリースノート/i,
    land: /\b(?:land|ship|commit and push|merge queue|(?:open|create|prepare|submit|raise|send) (?:a |the |this )?(?:pr|pull request))\b|(?:\bPR\b|プルリク).{0,12}(?:出し|作成|オープン|用意)|出荷|マージ準備|リリース準備/i,
    deprecation: /\b(?:deprecat\w*|sunset|retire|phase out|remove (?:the )?(?:old|legacy|obsolete))\b|廃止|非推奨|段階的に削除|提供終了/i,
    perf: /\b(?:perf|performance|optimi[sz]\w*|speed up|faster|slow|latency|throughput|bottleneck|memory usage)\b|高速化|最適化|遅い|速度改善|性能|パフォーマンス|レイテンシ|メモリ使用量|処理時間|軽量化/i,
    bugfix: /\b(?:bug(?:s|fix)?|fix(?:es|ing)?|repair|broken|regressions?|crash\w*|errors?|fails?|failing|incorrect|wrong|debug)\b|バグ|不具合|修正|直し|直す|障害|失敗|エラー|壊れ|クラッシュ|動かない|落ちる|治して/i,
    refactor: /\b(?:refactor\w*|restructure|simplify|extract|rename|reorganize|clean ?up|deduplicate|split|without changing behavior)\b|リファクタ|整理|共通化|分割|改名|名前変更|振る舞いを変えず|重複を解消/i,
    feature: /\b(?:add|implement|create|build|introduce|enable|support|feature|new functionality|write (?:a |an )?(?:\w+ ){0,3}(?:script|function|tests?|code|tool|program|module))\b|追加|実装|新設|新規|作成|作って|対応して|導入|拡張|(?:スクリプト|コード|関数|テスト)を書(?:いて|く)/i,
  },
  general: new Set(['bugfix','refactor','feature']),
  delivery: /\bPRs?\b|\b(?:CI|pull requests?)\b|プルリク/i,
  choice: /\b(?:or|either)\b|または|それとも|もしくは|か(?:機能|バグ|修正|リファクタ)/i,
};

const stackOrder: Stack[] = ['typescript','web','python','go','rust','scripts'];
const skill = (name: string) => ({ name, path: `.agents/skills/${name}/SKILL.md` });

export function selectRoute({request, paths, stacks, changes}: RouteInput): RouteResult {
  const reasons: Reason[] = [];
  const result: RouteResult = {workflow:'none', change_kind:null, skills:[], stacks:[], reasons,
    alternatives:[], question:null, next_command:null, status:'OK', exitCode:0};
  function ask(options: string[]): RouteResult {
    return {...result, status:'NEEDS_SCOPE', exitCode:2, skills:[], alternatives:options.slice(0,3),
      question: /[ぁ-んァ-ヶ一-龠]/.test(request) ? 'どの作業を進めますか？' : 'Which task should I work on?'};
  }
  function choose(workflow: Workflow, signal: Reason['signal'], match: string, change?: Change) {
    reasons.push({signal,match,chose:workflow});
    result.workflow = workflow;
    if (workflow === 'stop') return {...result, status:'STOP', exitCode:2} as const;
    if (workflow === 'readonly' || workflow === 'none') return result;
    result.skills.push(skill('forge-workflow'));
    if (change) {
      const gate = change.last_failed_gate_id?.match(/^[a-z0-9_.-]+$/i)?.[0] ?? 'GATE';
      result.change_kind = change.change_kind;
      result.next_command = workflow === 'recover'
        ? `forge diagnose "SYMPTOM" --attack-premise --change ${change.change_id} --gate ${gate} --premise "PREMISE" --probe "PROBE"`
        : 'forge overdrive --resume ' + change.change_id;
    } else if (workflow === 'land') {
      result.skills.push(skill('forge-land'));
      result.next_command = 'forge ship --dry-run';
    } else if (workflow === 'docs') {
      result.change_kind = 'spec-amendment';
      result.next_command = 'forge change --kind spec-amendment';
      return result;
    } else if (workflow !== 'resume' && workflow !== 'recover') {
      result.change_kind = workflow === 'perf' ? 'refactor' : workflow;
      result.skills.push(skill('forge-gate'));
      result.next_command = workflow === 'hotfix' ? 'forge hotfix start INCIDENT' : 'forge change --kind ' + result.change_kind;
    }

    const touched = new Set<Stack>();
    const domains = new Set<string>();
    for (const {path, stacks: direct, nearest, besideTla} of paths) {
      const matches = Object.entries(signals.domain).filter(([,pattern]) => pattern.test(path)).map(([name]) => name);
      if (besideTla && signals.cfg.test(path)) matches.push('forge-domain');
      for (const name of matches) {
        domains.add(name);
        reasons.push({signal:'path',match:path,chose:name});
      }
      const explicit = signals.scripts.test(path) ? [...direct, 'scripts' as const] : direct;
      const detected = explicit.length || matches.length || signals.docs.test(path) ? explicit : nearest;
      for (const stack of detected) {
        touched.add(stack);
        reasons.push({signal:'path', match:path, chose:'forge-verify-' + stack});
      }
    }
    if (!paths.length && workflow !== 'land' && !change) {
      for (const stack of stacks) touched.add(stack);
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

  const ids: string[] = request.toUpperCase().match(signals.changeId) ?? [];
  const waiting = changes.filter(c => (c.consecutive_same_gate_failures ?? 0) >= 2);
  const candidates = waiting.length ? waiting : changes;
  const selected = ids.length ? candidates.filter(c => ids.includes(c.change_id)) : candidates;
  if (waiting.length || (selected.length && (ids.length || signals.resume.test(request)))) {
    const relevant = selected.length ? selected : waiting;
    if (relevant.length !== 1) return ask(relevant.map(c => c.change_id));
    const change = relevant[0];
    return choose(waiting.length ? 'recover' : 'resume', 'ledger', change.change_id, change);
  }

  const stop = request.split(signals.clauses).find(part =>
    !signals.question.test(part) && !signals.implementation.test(part) && signals.stop.some(pattern => pattern.test(part)));
  const outside = request.match(signals.outside);
  if (!stop && outside && !paths.length && !signals.software.test(request)) return choose('none','text',outside[0]);
  const question = request.match(signals.question);
  if (!stop && question) return choose('readonly','text',question[0]);
  const docs = paths.length && paths.every(p => signals.docs.test(p.path));
  if (stop) return choose('stop','stop',stop.trim());
  if (docs) return choose('docs','path',paths[0].path);

  const hits = (Object.keys(signals.text) as (keyof typeof signals.text)[]).filter(key => signals.text[key].test(request));
  if (!hits.length) {
    const delivery = request.match(signals.delivery);
    return delivery ? choose('land','text',delivery[0]) : ask(['bugfix','feature','refactor']);
  }
  const [first] = hits;
  if (hits.length > 1 && (signals.choice.test(request) || signals.general.has(first))) {
    for (const chose of hits) reasons.push({signal:'text', match:request.match(signals.text[chose])![0], chose});
    return ask(hits);
  }
  return choose(first,'text',request.match(signals.text[first])![0]);
}
