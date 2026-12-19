// Evaluate supplied observations only. Execution, provenance and approvals belong to Forge.
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const label = x => typeof x === 'string' && x.trim().length > 0
const count = x => Number.isSafeInteger(x) && x >= 0
const positive = x => count(x) && x > 0
const digest = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const same = (obj, key, expected) => Object.hasOwn(obj, key) && obj[key] === expected

export function detect({ paths = [], goal = '' } = {}) {
  return /\b(?:releases?|ci\s*[/&-]\s*cd|rollouts?|rollbacks?|canary|blue[- ]green|deploy(?:ment)?s?|disaster recovery|failover|roll[ -]forward)\b|リリース|デプロイ|ロール(?:バック|アウト)|切り?戻し|(?:本番|配信先|公開先|トラフィック|新旧環境)(?:を|の)?切り?替え?|段階(?:的)?(?:公開|配信|展開)|障害復旧|災害復旧|カナリア|本番(?:反映|公開|適用)|配備/i.test(goal)
    || paths.some(path => /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.yml|azure-pipelines[^/]*\.ya?ml|Jenkinsfile(?:\..+)?|(?:deploy(?:ments?)?|releases?|rollouts?|rollback|pipelines?)\/.+)$/i.test(path.replaceAll('\\', '/')))
}

function validatePolicy(p, issue) {
  const weights = p.weights
  if (!Array.isArray(weights) || weights.at(-1) !== 100 ||
      weights.some((x, i) => !positive(x) || (i && x <= weights[i-1]))) {
    issue('PLAN', 'blocked', '公開率を正の整数で昇順にし、最後を100%にしてください。')
  } else if (weights.length === 1) {
    issue('SINGLE_STAGE', label(p.singleStageReason) ? 'warn' : 'blocked', '一括公開の理由と復旧手段を確認してください。')
  }
  if (!Array.isArray(p.requiredChecks) || !p.requiredChecks.length ||
      !p.requiredChecks.every(label) || new Set(p.requiredChecks).size !== p.requiredChecks.length) {
    issue('CI_POLICY', 'blocked', '必要なCI検査名を重複なく指定してください。')
  }
  if (!positive(p.minRequests) || !positive(p.minSeconds) || !positive(p.maxP95Ms) ||
      !count(p.maxErrorBps) || p.maxErrorBps > 10000 || !positive(p.rtoSeconds) || !count(p.rpoSeconds)) {
    issue('LIMITS', 'blocked', '観測時間、件数、許容エラー率、応答時間、復旧目標の値を確認してください。')
  }
}

function checkCompatibility(c, issue, requirePass) {
  if (c.mode === 'isolated') {
    if (!label(c.isolationEvidence)) issue('ISOLATION','blocked','旧版と共有するデータや外部契約がないことを確認してください。')
    requirePass(c.noSharedState, 'SHARED_STATE', '旧版との状態分離')
    requirePass(c.noSharedClients, 'SHARED_CLIENTS', '既存クライアントへの影響がないことの確認')
    return
  }
  if (!['compatible','expand','contract'].includes(c.mode)) {
    issue('COMPAT_MODE','blocked','変更の互換性区分が必要です。')
    return
  }
  requirePass(c.newReadsOld, 'NEW_READS_OLD', '新版による既存データの読取試験')
  if (c.mode !== 'contract') {
    requirePass(c.oldReadsNew, 'OLD_READS_NEW', '旧版による新版データの読取試験')
    return
  }
  if (!count(c.oldReaders) || !count(c.oldWriters) || !count(c.remainingRows)) {
    issue('RETIREMENT', 'blocked', '旧版利用数と未移行件数を観測してください。')
  } else if (c.oldReaders || c.oldWriters || c.remainingRows) {
    issue('RETIREMENT', 'fail', '旧版の読み書き、または未移行の行が残っています。旧構造の削除を延期してください。')
  }
  requirePass(c.contentMatches, 'RECONCILIATION', '移行後の内容照合')
}

function checkRecovery(r, p, mode, issue, requirePass) {
  if (!['rollback','forward'].includes(r.strategy) || !label(r.runbook)) {
    issue('RUNBOOK','blocked','復旧方式と手順の参照先が必要です。')
  } else if (mode === 'contract' && r.strategy === 'rollback') {
    requirePass(r.reverseMigrationTested, 'REVERSE', '旧構造を復元する手順の演習')
  }
  requirePass(r.drillPassed, 'DRILL', '復旧後に業務操作まで確認する演習')
  if (!count(r.durationSeconds) || !count(r.lostSeconds)) {
    issue('RECOVERY_OBSERVATION','blocked','復旧秒数とデータ損失秒数を確認してください。')
    return
  }
  if (r.durationSeconds > p.rtoSeconds) issue('RTO','fail','復旧時間が目標を超えています。')
  if (r.lostSeconds > p.rpoSeconds) issue('RPO','fail','データ損失が目標を超えています。')
}

export function assess(input) {
  const findings = []
  const metrics = { phase: null, validatedWeight: 0, evaluatedStages: 0, worstErrorBps: null, worstP95Ms: null }
  const result = { findings, metrics }
  const issue = (code, severity, message) => findings.push({code:'RELEASE_'+code, severity, message})
  const requirePass = (value, code, what) => {
    if (value !== true) issue(code, value === false ? 'fail' : 'blocked', what + (value === false ? 'が失敗しました。' : 'の証拠がありません。'))
  }
  if (!record(input) || !['preview','rollout','postdeploy'].includes(input.phase)) {
    issue('PHASE','blocked','評価の段階を指定してください。')
    return result
  }
  const {phase, revision, environment, artifactSha256, runId} = input
  metrics.phase = phase
  if (!label(revision) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) || !label(environment) || !digest(artifactSha256) || !label(runId)) {
    issue('TARGET','blocked','対象のコミット、環境、成果物ハッシュ、実行IDを指定してください。')
  }
  const section = k => record(input[k]) ? input[k] : {}
  const p = section('policy'), ci = section('ci'), c = section('compatibility')
  validatePolicy(p,issue)
  if (!label(ci.runId) || !digest(ci.artifactSha256) || !label(ci.revision)) {
    issue('CI_EVIDENCE','blocked','CIの実行記録とビルド対象が必要です。')
  } else if (ci.runId !== runId || ci.artifactSha256 !== artifactSha256 || ci.revision !== revision) {
    issue('CI_TARGET','fail','CIの結果が今回の実行・コミット・成果物に一致しません。')
  }
  if (Array.isArray(p.requiredChecks)) {
    for (const name of p.requiredChecks.filter(label)) {
      const checks = ci.checks
      if (!record(checks) || !same(checks,name,'pass')) {
        const failed = record(checks) && same(checks,name,'fail')
        issue('CI_CHECK',failed ? 'fail' : 'blocked',name + (failed ? ' が失敗しました。' : ' の成功記録がありません。'))
      }
    }
  }
  checkCompatibility(c, issue, requirePass)
  checkRecovery(section('recovery'),p,c.mode,issue,requirePass)
  const stages = input.stages ?? []
  if (!Array.isArray(stages)) {
    issue('STAGES','blocked','公開段階の記録は配列で指定してください。')
    return result
  }
  const weights = Array.isArray(p.weights) ? p.weights : []
  if (phase === 'preview' && stages.length) issue('PREVIEW','fail','適用記録がある場合は公開中または配備後として評価してください。')
  if (stages.length > weights.length) issue('EXTRA_STAGE','fail','計画外の公開段階が含まれています。')
  let previousEnd = 0
  for (const [i, stage] of stages.entries()) {
    const msg = '段階' + (i+1) + '　'
    if (!record(stage)) {
      issue('INVALID_STAGE','blocked',msg+'実行記録が欠けています。')
      continue
    }
    metrics.evaluatedStages++
    if (stage.state === 'unknown') {
      issue('STATE','unknown',msg+'適用の成否が不明です。公開拡大・再送前に対象環境を照会してください。')
      continue
    }
    if (stage.state !== 'applied') {
      issue('STATE',stage.state === 'rejected' ? 'fail' : 'blocked',msg+'正常に適用された記録がありません。')
      continue
    }
    if (!digest(stage.artifactSha256) || !label(stage.environment) || !label(stage.runId)) {
      issue('OBSERVATION','blocked',msg+'成果物・環境・実行IDを観測してください。')
    } else if (stage.artifactSha256 !== artifactSha256 || stage.environment !== environment || stage.runId !== runId) {
      issue('PROMOTION','fail',msg+'検証対象の成果物・環境・実行IDと一致しません。')
    }
    if (stage.weight !== weights[i]) issue('WEIGHT','fail',msg+'公開率の順番または値が計画と異なります。')
    if (!count(stage.startSeconds) || !count(stage.endSeconds)) {
      issue('WINDOW','blocked',msg+'開始・終了時点が必要です。')
    } else {
      if (stage.startSeconds < previousEnd || stage.endSeconds < stage.startSeconds) issue('SEQUENCE','fail',msg+'前段の評価完了より前に拡大したか、観測時刻が逆転しています。')
      if (stage.endSeconds - stage.startSeconds < p.minSeconds) issue('WINDOW','blocked',msg+'観測時間が不足しています。')
      previousEnd = stage.endSeconds
    }
    requirePass(stage.businessPassed, 'BUSINESS', msg+'代表業務の確認')
    if (!positive(stage.requests) || !count(stage.errors) || stage.errors > stage.requests || !Number.isFinite(stage.p95Ms) || stage.p95Ms < 0) {
      issue('TELEMETRY','blocked',msg+'有効な測定値が揃っていません。')
      continue
    }
    if (stage.requests < p.minRequests) issue('SAMPLE','blocked',msg+'リクエスト数が不足しています。')
    const bps = stage.errors / stage.requests * 10000
    metrics.worstErrorBps = Math.max(metrics.worstErrorBps ?? 0,bps)
    metrics.worstP95Ms = Math.max(metrics.worstP95Ms ?? 0,stage.p95Ms)
    if (count(p.maxErrorBps) && BigInt(stage.errors)*10000n > BigInt(p.maxErrorBps)*BigInt(stage.requests)) issue('ERROR_RATE','fail',msg+'エラー率が上限を超えています。')
    if (stage.p95Ms > p.maxP95Ms) issue('LATENCY','fail',msg+'応答時間の95パーセンタイルが上限を超えています。')
    if (findings.every(f=>f.severity==='warn')) metrics.validatedWeight = stage.weight
  }
  if (phase !== 'preview' && !stages.length) issue('MISSING','blocked','実際の適用と配備後の観測記録が必要です。')
  else if (phase === 'postdeploy' && stages.length < weights.length) issue('INCOMPLETE','blocked','すべての公開段階を確認できていません。')
  return result
}
