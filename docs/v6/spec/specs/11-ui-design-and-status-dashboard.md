# 11. UI 設計ワークフロー統合＆デジタル庁デザインシステム（DADS）準拠 Jira 風進捗ダッシュボード 技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-11`
- **所属コンテキスト**: Workflow & Evaluation Context（UI 設計・視覚検証・実行時検証レーン）＋ Presentation & Observation Surface（Read-Only ダッシュボード）
- **関連スキーマ**: [status-dashboard.schema.json](../schemas/status-dashboard.schema.json), [workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)
- **依存**: [01-core-kernel.md](./01-core-kernel.md), [02-pack-ddd.md](./02-pack-ddd.md), [05-security-and-governance.md](./05-security-and-governance.md), [06-host-adapters-and-packaging.md](./06-host-adapters-and-packaging.md), [07-verification-and-acceptance.md](./07-verification-and-acceptance.md), [10-day2-evolution-amendment-and-bugfix.md](./10-day2-evolution-amendment-and-bugfix.md), [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md)
- **v6.0 要点**: `Overdrive Mode` Zero-Pause UI ループ（`OQ-*` を `forge compare` 実測で決着）・プロジェクトローカル `verify-<app>` Feature Map（`.mutations` 感度証明）・ステートフル UI 性質ベースファジング・View 6 への `decisions.tsv` / `trail_audit` / `forge trail-audit` / `forge domain model-check` 統合。対応不変条件: INV-23・INV-24（UI／ダッシュボード）、INV-26・INV-27・INV-28（自走・感度証明・判断証跡監査）。**全表示は [status-dashboard.schema.json](../schemas/status-dashboard.schema.json) に定義されたフィールドのみから描画する**（v6.0 で同スキーマに追加された `items[].autonomy_grant_active`・`items[].trail_audit_status`・`items[].run_id`・拡張 `data.trail_audit` を含む。スキーマ外の値をダッシュボード側で推測・合成しない）。

---

## Part A: UI 設計があるシステム開発のエンドツーエンド組み込み仕様

UI を持つ Web / デスクトップアプリ案件では、UI 設計を後付けや別ワークフローにせず、Day 1 構築・Day 2+ 仕様改訂の標準パイプラインへ以下のように直接組み込む（UI を持たない API / CLI / SQL-only / Infra-only 案件では自動スキップし、ノイズを出さない）。

```mermaid
flowchart TD
    DDD["1. DDD: domain.yaml (ユーザーフロー・画面一覧・用語)"]
    DS["2. Design Token Contract (design-system/: W3C DTCG + 公式DADSプリセット可)"]
    MOCK["3. 使い捨てHTMLモックアップ (4状態 + レスポンシブ + Egress Consent)"]
    ARENA["3a. forge compare (overdrive: 2〜3 試作で OQ-* を実測決着)"]
    SPEC["4. Living UI Spec (AC-* + キーボード/WAI-ARIA/WCAG 2.2 AA基準)"]
    APP["5. Component Implementation (Worktree + トークン参照強制・生カラーコード禁止)"]
    VIS["6. 4-State Visual Verify (Playwright + @axe-core/playwright・最大5回)"]
    FMAP["7. Runtime Feature Map (verify-app + features/*.md + .mutations)"]
    PBT["8. Stateful UI PBT Fuzzing (遷移ごとの普遍 UI 不変条件)"]
    GATE["9. 独立 Gate G1 + G5 (視覚証跡・a11y・トークン・感度証明を検証し最終PASS)"]

    DDD --> DS --> MOCK --> SPEC --> APP --> VIS --> FMAP --> PBT --> GATE
    MOCK -. "OQ-* 発生" .-> ARENA -. "勝者を decisions.tsv へ" .-> SPEC
```

### A.1 Design Token Contract（`design-system/`）の確保（`MUST`）
- UI スコープが検出された場合、実装着工前に `design-system/`（`design-tokens.json` [W3C DTCG 準拠]・`design-system.md`・`ui-patterns.md`）を正本として確保する。`design-system/generated/tokens.css` のみ生カラーコードを免除し（`design-tokens.json` との SHA 一致検査）、アプリ側 `.css` / `.tsx` / `.vue` / `.html` の生カラーコードは Lint で全面禁止する（[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) Part 2）。
- **デジタル庁デザインシステム（DADS）公式プリセット**: 企業・プロジェクト固有ブランドが未定の場合、既定ベースラインとして公式 **`@digital-go-jp/design-tokens@2.1.0`** 準拠トークン（JIS X 8341-3:2016 AA ＋ WCAG 2.1/2.2 AA・44px 最小ヒット領域・Noto Sans JP・`4px` 黒枠＋`2px` `#ffd43d` 黄色フォーカスリング）を選択・派生できる。
- **任意外部デザインツール連携（Egress Consent 必須）**: 外部ツール（Figma DTCG 読込等）は利用可能時のみ任意併用し、外部送信を伴う場合は `egress_consent`（`per-feature` / `standing` / `off`）を厳守する。ツール不在・認証失敗時は自動ローカル HTML モックアップへフォールバックし、仕様化を絶対に止めない（`MUST`）。未同意の外部送信は `overdrive` でも One-Way Door ④（[05](./05-security-and-governance.md) §5.2）として停止する。

### A.2 使い捨て HTML モックアップ＆Living UI Spec
- `changes/CHG-NNN/mockups/`（Day 1 は `system/mockups/`）へ、外部アセット依存なし・生カラーコード禁止（トークン変数のみ）の HTML モックアップを生成する。
- すべての主要画面について **4 状態（`default` / `empty` / `loading` / `error`）** と **2 ビューポート（Desktop / Mobile）** を定義し、受入条件（`AC-*`）へ以下を必須明記する：
  - キーボード操作のみで全機能へ到達可能であること
  - フォーカス可視性・WAI-ARIA ロール・コントラスト比（WCAG 2.2 AA）
  - 200% 拡大・ユーザーフォント変更時にレイアウト破綻しないこと

### A.3 実装後 4-State Visual Verify Loop ＆ 独立 Gate G5 検証
- **Visual Verify Loop（`forge eval --phase visual`）**: 組み込み `VisualProbe` は Web（Playwright / Claude Preview MCP / Antigravity Browser）に統一する。CI・Gate 判定の正本ランナーは **Playwright ＋ `@axe-core/playwright`**（`AxeBuilder` に `wcag2a` / `wcag2aa` / `wcag21aa` / `wcag22aa` タグ指定）とし、4 状態 × 2 ビューポート（最低 8 キャプチャ）のスクリーンショット・アクセシビリティツリー・計算済みスタイル・axe 結果を `reports/visual-evidence/<change-id>/` に保存する。`empty` / `loading` / `error` 状態は `page.route()` による決定論的レスポンス差替えで再現し、実バックエンドの偶然に依存しない。
- **反復上限と実行環境**: 承認スコープ（`overdrive` は `autonomy_grant` 範囲）内のみ最大 5 回反復修正する（非ブロッキング・ワークフロー状態変更不可）。開発サーバーは `127.0.0.1` バインド＋`SAFE_TOOL_ENV_ALLOWLIST`＋`shell: false` で起動し、終了・異常時は `killProcessTree(pid)` で孫プロセスまで確実終了する（Windows `taskkill.exe /PID <pid> /T /F`）。WPF 等のデスクトップ UI はプロジェクト宣言の外部検証コマンドへ委譲する。
- **独立 Gate G1 / G5**: 独立 Evaluator が視覚証跡と `design-system/`・`AC-*`・a11y 結果・A.5 Feature Map 結果・A.6 ファジング結果を突き合わせ、トークン逸脱・生カラーコード・4 状態欠落・axe `serious` / `critical` 違反・UI 不変条件違反がゼロ、かつ全 UI ゲートが感度証明済み（`UNCALIBRATED_GATE` ゼロ）のときのみ `PASS` とする。
- **Day 2+ UI 仕様改訂**: 稼働後 UI 変更時は `forge change --kind spec-amendment` で影響画面のモック差分と現行画面の回帰スクリーンショットを比較し、`forge reconcile <CHG-NNN> --prepare` で `design-system/` と Living UI Spec を更新する。

### A.4 `Overdrive Mode` Zero-Pause UI ループ（v6.0 — INV-26 `MUST`）

`execution_mode: "overdrive"`（既定）では、UI 設計の曖昧な選択（`OQ-*`）を人間の承認待ちで止めず、`forge compare` の実測で決着させたうえで **Design Token Contract → Component Implementation → 4-State Visual Verify → Runtime Feature Map → Stateful UI PBT Fuzzing** を無停止で駆動する（カーネル側契約は [01](./01-core-kernel.md) §3.2）。

| 論点 | `overdrive`（既定） | `governed`（opt-in） |
|---|---|---|
| 測定で決着可能な UI `OQ-*`（レイアウト密度・ナビゲーション構造・コンポーネント選択・空状態表現 等） | `forge compare "<OQ-NNN>" --candidates <2..3>` が使い捨て Worktree に 2〜3 本のライブ試作を並列生成し、各候補へ A.3 の 4-State Visual Verify・A.6 のファジングを同一条件で実行して勝者を決定 | 人間が選択（`arena` 結果は参考証跡として添付可） |
| 勝者決定規則 | ①適格条件: axe `serious` / `critical` 0 件・トークン違反 0 件・UI 不変条件違反 0 件・該当 `AC-*` 全充足。②適格候補間のタイブレーク: axe `moderate` 件数 → 4 状態 × 2 ビューポートでの水平オーバーフロー余裕 → 差分行数の少なさの順。判定は決定論で、モデルの好みを入れない | 同左の指標を表示し人間が判断 |
| 記録 | 勝者・敗者の証跡パス・判定指標を `decisions.tsv`（`phase=SCOPING`）へ原子追記し、ダッシュボード View 7 では当該 `decision_id` を `status: "local-draft-selected"` として表示 | 人間回答まで `status: "open"` |
| 全候補が不適格 | 同一 `gate_id`（`ui-arena`）の失敗として計上し、2 連敗で `PREMISE_ATTACK_REQUIRED`（[01](./01-core-kernel.md) §3.3） | 人間へ差戻し |
| 停止する論点 | 測定で決着できない製品方向性（ブランド表現・文言のトーン・情報の優先順位が製品の意味を変える場合）のみ `BLOCKED`。外部デザインツールへの未同意送信・本番 UI 配備は One-Way Door として `IRREVERSIBLE_BOUNDARY_PAUSE` | 全承認ゲートで停止 |

- 試作 Worktree は `forge worktree clean` で破棄し、勝者の差分のみを変更ブランチへ取り込む。試作中の開発サーバー・ブラウザは A.3 と同じ `killProcessTree` で回収し、`stuck_after_ms` Watchdog（[01](./01-core-kernel.md) §3.4）の監視対象に含める。

### A.5 プロジェクトローカル実行時検証スキル `verify-<app>` ＋ `features/*.md` Feature Map（v6.0 — INV-27 `MUST`）

UI を持つ導入先アプリには、`forge-workflow` が対象アプリごとに 1 つだけ **`verify-<app>`** スキルをオンデマンド生成する（配置・行数・同梱 5 スキルとの別計上は [06](./06-host-adapters-and-packaging.md) §2.1 が正本）。

```text
.agents/skills/verify-<app>/
├── SKILL.md                     # 80 行以内・ホスト中立（forge CLI と Feature Map の参照のみ）
└── features/
    ├── <feature>.md             # 利用者視点の受入シナリオ + Launch / Doctor / Drive / Evidence / Cleanup
    └── <feature>.mutations      # 植込みミュータント（JSON Lines）— シナリオ感度証明
.claude/skills/verify-<app>/      # 上記のバイト一致コピー（forge manifest sync --check で差分ゼロ検査）
```

- **決定論コマンド 5 項目（`MUST`）**: `SKILL.md` / `features/<feature>.md` は次の 5 コマンドを固定文字列で宣言し、エージェントに即興させない。

| 項目 | 内容 | 制約 |
|---|---|---|
| **Launch** | 開発サーバー起動コマンド | `127.0.0.1` バインド・`SAFE_TOOL_ENV_ALLOWLIST`・`shell: false` |
| **Doctor** | 前提確認（ポート空き・Docker・シードデータ・ブラウザバイナリ） | 失敗時は環境前提不足として `BLOCKED`（`2`）、テスト失敗と混同しない |
| **Drive** | Playwright ドライバ CLI によるシナリオ実行 | 要素特定は `getByRole` / `getByLabel` 優先（a11y ツリーで到達不能な操作はシナリオ不合格） |
| **Evidence** | スクリーンショット・トレース・コンソールログ・`run_proof` 形式（`command`, `exit_code`, `observed_excerpt`, `breaks_intent`）の再現コマンド | 出力先は `reports/visual-evidence/<change-id>/`、書込前シークレットスキャン（[05](./05-security-and-governance.md) §3） |
| **Cleanup** | `killProcessTree` による孫プロセス停止と一時データ削除 | Win32 `windowsHide: true` |

- **`features/<feature>.md` 受入シナリオ**: 実装構造ではなく利用者の視点（「請求書一覧で未入金だけに絞り込める」等）で `Given / When / Then` を書き、各シナリオを `AC-*` ID に紐付ける。実行は `forge verify --scope app` から Drive コマンドを呼ぶ。
- **`.mutations` 感度証明（`GateCalibration` — [01](./01-core-kernel.md) §5.3）**: `<feature>.mutations` は 1 行 1 ミュータントの JSON Lines（`{ "id", "kind": "remove-element" | "neutralize-handler" | "break-aria" | "source-patch", "target", "expected_failing_scenario" }`）とする。DOM 系ミュータントは Playwright `page.addInitScript()` / `page.route()` でテスト用ブラウザコンテキスト内にのみ注入し、`source-patch` は使い捨て Worktree 内でのみ適用する。各ミュータント適用時に `expected_failing_scenario` が **赤になること** を検証し、赤にならないシナリオは `UNCALIBRATED_GATE`（`blocking: true`）として G1 の根拠から除外する。
- **散文追記の禁止**: `SKILL.md` と `features/*.md` の生成・更新は `forge` CLI 経由のみとし、エージェントによる散文追記は AI Prose Write-Ban（[05](./05-security-and-governance.md) §4）の対象とする。

### A.6 ステートフル UI 性質ベースファジング（Bombadil 方式 Invariant Fuzzing — v6.0 — INV-27 `MUST`）

例示シナリオ（A.5）が「想定した道筋」を検証するのに対し、本ファジングは **ランダムだが有効な操作列** で想定外の遷移を探索する。Playwright 上のモデルベースランナーとして `forge eval --phase visual` に組み込む。

- **行動アルファベット**: `click` / `input` / `tab` / `back` / `resize` の 5 種。各ステップで現在の a11y ツリーから可視かつ有効な対話要素のみを候補とし（`getByRole` 由来）、`input` 値は `AC-*` と `domain.yaml` の型・制約から生成する。`resize` は Desktop / Mobile ビューポートと 200% ズーム相当幅の間で切替える。
- **遷移ごとに検査する普遍 UI 不変条件**（1 つでも破れたら違反）：

| # | 不変条件 | 機械判定 |
|---|---|---|
| U1 | 未捕捉エラーゼロ | `page.on('pageerror')` 発火 0 件、`page.on('console')` の `type() === 'error'` 0 件 |
| U2 | 水平オーバーフローゼロ | `document.documentElement.scrollWidth <= document.documentElement.clientWidth` |
| U3 | ARIA 破損・フォーカストラップゼロ | 新規状態ごとに `@axe-core/playwright` の ARIA 系ルールで違反 0 件、`aria-modal="true"` のダイアログ外でフォーカスが閉じ込められない（Tab 連打でフォーカス可能要素を巡回でき、モーダルは `Escape` で閉じる） |
| U4 | ローディング固着ゼロ | `aria-busy="true"` またはローディング表示が `loading_timeout_ms`（プロジェクト設定、既定 `10000`）を超えて残存しない |

- **再現性**: 乱数シードを固定・記録し、違反検出時は操作列を最小化（shrink）した再生スクリプトと `run_proof` を `reports/visual-evidence/<change-id>/pbt/` へ保存する。シードと最小化済み操作列のみで同一違反を再現できない結果は合格・不合格どちらの根拠にもしない。
- **ランナー自体の感度証明**: U1〜U4 それぞれに対応する植込みミュータント（`console.error` 注入・固定幅要素の挿入・`role` 属性の破壊・`aria-busy` の固着）で、ランナーが違反を検出することを `GateCalibration` として証明する。未証明のランナー結果は `UNCALIBRATED_GATE`。
- **予算**: 操作列数・最大ステップ数・合計時間はプロジェクト設定で固定し、`overdrive` でも勝手に延長・短縮しない（予算変更は `decisions.tsv` へ理由付きで記録）。

---

## Part B: デジタル庁公式デザインシステム（DADS）準拠・Jira 風 7 ビュー進捗ダッシュボード

開発中のシステムの進捗・品質ゲート・ドリフト・仕様相談・自走実行の判断証跡を、人間がいつでも直感的に確認できる **Read-Only 進捗ダッシュボード（`forge status --dashboard`）** を標準提供する。データモデルは [status-dashboard.schema.json](../schemas/status-dashboard.schema.json)（`schema: "forge-dashboard/v1"`、`read_only_authority: true`）を唯一の正本とする。

### B.1 デジタル庁公式 UI ガイドライン（`@digital-go-jp/design-tokens@2.1.0`）準拠要件（`MUST`）

ダッシュボードの HTML/CSS/コンポーネントは、デジタル庁デザインシステム（DADS）公式トークンおよび JIS X 8341-3:2016 AA ＋ WCAG 2.2 AA に厳格準拠しなければならない（スナップショットの `design_system` は `baseline: "digital-agency-design-system"`・`tokens_version: "2.1.0"`・`wcag_level: "AA"`・`jis_x_8341_3: true`）：

| ガイドライン領域 | 必須実装仕様（`MUST` — [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.2 完全一致） |
|---|---|
| **公式カラー体系** | 主要アクション・情報色 **`#0017c1`**（`--color-key-900` / `blue-900`；補助 `blue-800` `#0031d8`、リンク `#00118f` `blue-1000`）、本文インク **`#333333`**（`solid-gray-800`；強調 `#1a1a1a`）、補助ラベル **`#666666`**（`solid-gray-600`）、ページ背景 **`#f2f2f2`**（`solid-gray-50`）/ カード **`#ffffff`**、UI 枠線 **`#767676`**（`solid-gray-536`、非テキストコントラスト ≥ 3:1）、エラー **`#ec0000`**（`red-800`）＋背景 **`#fdeeee`**（`red-50`）（**`#fdeeee` 上の本文テキストは `#333333`（`11.22:1`）を使い、`#ec0000` は枠線・アイコン等の非テキスト要素に限定**。`#ec0000` を文字色に使えるのは `#ffffff` 背景上（`4.60:1`）または 18pt 以上の大きな文字のみ。`#fdeeee` 上で強調ラベルを赤系文字にする場合は `#a90000`（`red-1000` 相当、`6.94:1`）を使う。`#ec0000` 文字 on `#fdeeee` は `4.08:1` で AA 未達のため禁止）、警告背景 **`#fbf5e0`**（`yellow-50`）＋左帯 **`#927200`**（`yellow-900`）、成功 **`#197a4b`**（`green-800`）。**色だけに依存した状態表現を禁止し、必ずアイコン／テキストラベルを併記**。 |
| **フォーカスハイライト** | 全インタラクティブ要素に DADS 公式の高視認 2 重フォーカスリング（**`outline: 4px solid #000000; outline-offset: 2px; box-shadow: 0 0 0 2px #ffd43d;`**）を適用。 |
| **タイポグラフィ** | 基本フォント `'Noto Sans JP', -apple-system, BlinkMacSystemFont, sans-serif`、コード・SHA・ID は `'Noto Sans Mono', ui-monospace, monospace`、本文 `16px / line-height 1.7`。**文字の画像化および日本語長文の斜体（イタリック）を禁止**。 |
| **操作性・レスポンシブ** | ボタン・タブ・入力・セレクトのタップ／ヒット領域 **`min-height: 44px`**、200% ズームおよび 600px 以下モバイル幅で水平スクロール破綻ゼロ。 |
| **WAI-ARIA・支援技術** | `role="tablist"` / `role="tab"` / `role="tabpanel"`・`aria-selected`・`aria-live="polite"`（鮮度・警告通知）・ランドマーク（`header`, `nav`, `main`, `aside`）および完全キーボードナビゲーション。 |

### B.2 Jira 風 7 ビュー構成（`status-dashboard.schema.json` 準拠）

`data.views` は `board` / `backlog` / `timeline` / `features` / `quality` / `observations` / `spec-decisions` の 7 値固定（`minItems: 7` / `maxItems: 7`）であり、v6.0 でもビュー数は増やさない。

| # | ビュー名（`data.views` 値） | 表示内容（すべて Read-Only・スキーマ `snake_case`・14 `WorkflowState` 厳格束縛） |
|---|---|---|
| **1** | **カンバンボード（`board`）** | `items[].state` による `SCOPING` / `SPEC_EVALUATING` / `SPEC_APPROVED` / `IMPLEMENTING` / `SELF_CHECKING` / `EVALUATING` / `READY_TO_SHIP` / `DELIVERED` / `HOTFIX_EXPEDITED` / `RECONCILING` / `RECONCILED` の 11 列カード（検索・`risk_tier`・`context_id`・`release_tag`・`execution_mode` フィルタ付き）。各カードに B.4 の `execution_mode` バッジを表示。**`UNKNOWN` / `FAILED` / `BLOCKED` の 3 状態はボード最上部の赤色アラート帯（背景 `#fdeeee`＋`#ec0000` 左枠線・アイコン＋本文 `#333333`）へ常時ピン留めし絶対に隠さない** |
| **2** | **バックログ＆一覧（`backlog`）** | 全 Feature・Change Delta（`CHG-NNN`）のテーブル一覧。`id`・`title`・`kind`・`risk_tier`・`execution_mode`・`approval_verified`・`next_command` 列 |
| **3** | **タイムライン＆バーンダウン（`timeline`）** | `features[].progress_pct`、Hotfix 72 時間精算カウントダウン（`items[].reconciliation_due_at`：正本 `change.yaml` から投影）、`wfi_summary`（`draft` / `human_pending` / `human_blocked` / `approved` / `applied` / `verified` / `rejected` の排他 7 区分）進捗 |
| **4** | **フィーチャー／ドメイン俯瞰（`features`）** | Bounded Context 別（`context_id`）・Feature 別集計（`display_name`・`phase`・`warnings`；`dashboard-labels.json` 日本語表示名対応；不正 JSON は `LABEL_FILE_INVALID` エラー明示） |
| **5** | **品質ゲート＆ドリフト証跡（`quality`）** | `quality_summary.mechanical_pass_rate` と `independent_verdict_pass_rate` の分離表示、4 層ドリフト（`drift_layers.{spec,domain,sql,cloud}` の `clean` / `drifted` / `not-run`）、`evidence_digests`（SQL/Cloud・`statechart/*`・`ketchup/*` 証跡ハッシュ）、`hotfix_reconciliation_overdue` |
| **6** | **Observations & Decision Trail（`observations`）— 観測履歴・`decisions.tsv`・Cross-Vendor Morning Audit** | ステータス変化履歴・通知一覧・連続観測滞在時間（`items[].observed_dwell_seconds`、`observations` 最大 200 件・30 日保持；観測欠損でリセット、エラー時は凍結；既読はブラウザローカルのみ）に加え、B.5 の `decisions.tsv` 判断証跡・`trail_audit`・`forge trail-audit` 要約・`forge domain model-check` 状態図 |
| **7** | **仕様の相談（`spec-decisions`）** | 未決事項（`spec_decisions[]` の `decision_id`・`question`・`options`）・Concept Test 境界論点の比較閲覧（`status` は `open` / `local-draft-selected` のみ — `overdrive` で `forge compare` が決着させた論点は `local-draft-selected`。ワークフロー承認や状態書換を一切行わない） |

### B.3 鮮度・障害可視化と Read-Only 絶対不変条件（`MUST`）
- **4 つの独立タイムスタンプ表示**: `freshness.checked_at`・`changed_at`・`last_success_at`・`attempted_at` をヘッダへ常時表示する。
- **障害・停止時の正直な表示**: コレクタ停止時は前回キャッシュが表示できても **必ず `freshness.stale: true` 警告** を出す（スキーマ上 `stale: true` のとき `presentation.connection_state` は `stale` / `disconnected` / `error` のいずれか）。パース失敗時は直近正常データ（last-good）を保持しつつ `error` と未更新時刻を明示し、`data: null` のときは `error` 文字列を必ず表示する。
- **W3C CSP 配信面別 3 プロファイル（`MUST` — [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.1 と完全一致）**: CSP の配信手段によって有効なディレクティブが異なるため、配信面ごとに次の 3 種を使い分ける。いずれの面でもこれより緩めない。

  | # | 配信面 | 配信手段 | ポリシー |
  |---|---|---|---|
  | 1 | **認証付きループバック**（`GET /`） | HTTP レスポンスヘッダ `Content-Security-Policy` | `default-src 'none'; connect-src 'self'; script-src 'nonce-<rand>'; style-src 'nonce-<rand>'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';` |
  | 2 | **静的 HTML**（オフライン出力・Claude Artifacts・ChatGPT Sites） | `<meta http-equiv="Content-Security-Policy">`（配信基盤が HTTP ヘッダを付与できる場合は同ポリシーをヘッダでも付与） | `default-src 'none'; connect-src 'none'; script-src 'nonce-<rand>'; style-src 'nonce-<rand>'; img-src data:; base-uri 'none'; form-action 'none';`（`<meta>` 配信では `frame-ancestors` が無視されるため記載しない。クリックジャッキング防止が必要な面ではヘッダ側で付与する） |
  | 3 | **MCP Apps `ui://` サンドボックス iframe** | ホストが適用する iframe CSP | 埋め込み元ホストの親オリジンのみを許す `frame-ancestors <host-origin>`＋`connect-src 'none'`（データはホスト経由の `postMessage` のみ受領）。その他のディレクティブは 2 と同等以上 |

  - 3 種とも外部フォント CDN 読込および外部ホスト化を招く不正な `font-src local` 指定を禁止し、CSS `src: local('Noto Sans JP')`＋システムフォントフォールバックを使用する。
- **XSS / DNS Rebinding 防御（`MUST`）**: 認証付きループバック API（`Host`/`Origin`/`Sec-Fetch-Site` 検証・Bearer / `HttpOnly; SameSite=Strict`）、下記の埋め込み JSON エスケープ、`textContent` のみ（`innerHTML` 禁止を AST Lint で強制）を必須とする（[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.1）。
- **埋め込み JSON エスケープ（`MUST`）**: `<script type="application/json">` へ埋め込むスナップショットは `JSON.stringify` 後に次の 5 文字を置換する。

  | 置換前 | 置換後 |
  |---|---|
  | `<`（U+003C） | `\u003c` |
  | `>`（U+003E） | `\u003e` |
  | `&`（U+0026） | `\u0026` |
  | U+2028（LINE SEPARATOR） | `\u2028` |
  | U+2029（PARAGRAPH SEPARATOR） | `\u2029` |

- **Read-Only 絶対不変条件**: ダッシュボード上のいかなる操作も `approval`・`autonomy_grant`・`execution_mode`・`state`・ゲート判定を変更してはならない（`MUST NOT`）。スーパーバイザのループバックエンドポイントは次の **5 件の固定 Allowlist** のみとし、それ以外のメソッド・パスは `404` / `405` を返す。v6.0 でも書込・承認エンドポイントを追加しない。
  1. `POST /auth` — セッションブートストラップ専用（URL フラグメント由来の 1 回限りトークンを `HttpOnly; SameSite=Strict` Cookie へ交換。同一 `Origin`＋`Host === 127.0.0.1:<port>` を検証し、レジャー・プロジェクトへの変更はゼロ）
  2. `GET /` — DADS 7 ビュー HTML
  3. `GET /api/v1/snapshot` — `forge-dashboard/v1`
  4. `GET /api/v1/observations` — 最大 200 件・30 日
  5. `GET /api/v1/health` — コレクタ鮮度・`nonce`・`stale` 状態

### B.4 `execution_mode` バッジ（v6.0 — `MUST`）
- `items[].execution_mode`（`"overdrive"` | `"governed"`）を View 1 のカードと View 2 の一覧に、`overdrive` / `governed` のテキストバッジ（`--dads-key-blue` `#0017c1` 枠・文字 `--dads-ink-primary` `#333333`）で表示する。色だけで区別しない。
- `execution_mode` はスキーマ上任意フィールドである。欠落時はカーネル既定値（`"overdrive"`）を推測表示せず「モード未記録」と表示する。
- `approval_verified` の表示はモードで分ける：`governed` では `true` / `false` を「人間承認済み」/「人間承認待ち」と表示する。
- `overdrive` の自律付与状態は `items[].autonomy_grant_active`（`boolean`）のみから描画する（`approval_verified` から推測しない）：
  - `true` → **「自律付与済 (Active)」**（不可逆境界では停止する旨を補足表示）
  - `false` → **「自律未発行 (Pre-Grant / Blocked)」**（`SPEC_APPROVED` 前、または `BLOCKED` 進入後で `forge unblock --reverify` による新しい `autonomy_grant` 発行前）
  - 欠落 → 「自律付与状態 未記録」（`true` / `false` を推測表示しない）
  - スキーマ上 `autonomy_grant_active: true` は `execution_mode: "overdrive"` のときのみ有効であり、`governed` の item に `true` が来た場合はスナップショット不正として `error` 表示する。
- **現在の `run_id` の投影**: 各 workflow item はコレクタが当該 `changes/CHG-NNN/state.json.run_id`（現在アクティブな実行）を `items[].run_id` へそのまま投影し（`execution_mode: "overdrive"` の item ではスキーマ上 `run_id` 必須・非 `null`）、View 6 は **`data.trail_audit.audited_run_ids.includes(item.run_id)`** でのみ監査済みと判定する（`CHG-NNN` 一致では判定しない）。同一 `CHG-NNN` が再実行されて `run_id` が変わると、`item.run_id` は旧 `audited_run_ids[]` に含まれなくなるため **直ちに `UNAUDITED`（「監査未実施」）表示へ戻り**、再監査で新 `run_id` が `audited_run_ids[]` に入るまで解除しない（判定規約は §B.5「実行単位の監査状態」）。

### B.5 View 6「Observations & Decision Trail」— `decisions.tsv`・`trail_audit`・`forge trail-audit`・`forge domain model-check`（v6.0 — INV-28 `MUST`）

無人の `Overdrive Mode` 実行（`forge overdrive --loop` 等）の翌朝確認を View 6 の 1 画面で完結させる（描画規約の正本は [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.4）。

- **データ源（スキーマ既存フィールドのみ）**：

| 表示要素 | スナップショット上の供給元 | 描画規約 |
|---|---|---|
| `decisions.tsv` 判断証跡 | `changes/CHG-NNN/decisions.tsv`（列 `ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`）をコレクタが `data.observations[]` へ投影：`timestamp` ← `ts`、`item_id` ← `CHG-NNN`、`event` ← `DECISION:<phase>`、`detail` ← `decision` / `result` / `evidence` の連結（`maxLength: 512` で切詰め） | 数式中和用の先頭 `'` を除去せず `textContent` で生文字列描画。上限は既存 Observations と同一（最大 200 件・30 日）、それ以上は `forge trail-audit` へ誘導 |
| Cross-Vendor Morning Audit | `data.trail_audit` の `reviewed_by_model` / `verified_rows` / `attention_flags[]` / `audit_status` / `audited_run_ids[]` / `decisions_tsv_sha256` / `transcript_sha256` / `audited_at` | 監査モデル名・照合済み行数・監査時刻・監査対象 `run_id` 一覧を表示。`attention_flags[]` が 1 件以上、または `audit_status` が `GAP_DETECTED` / `DEGRADED_SINGLE_VENDOR` の場合は View 6 最上部へピン留めアラート帯（`--dads-error-bg` `#fdeeee` 背景＋`--dads-error` `#ec0000` 左枠線・アイコン＋本文 `--dads-ink-primary` `#333333`）で全件表示（先頭が `CHG-NNN:` のフラグは該当カードへリンク）。現在の `decisions.tsv` の SHA-256 が `decisions_tsv_sha256` と一致しない場合は `GAP_DETECTED` として扱う |
| 実行単位の監査状態 | `items[].trail_audit_status`（任意、`"VERIFIED"` / `"DEGRADED_SINGLE_VENDOR"` / `"UNAUDITED"` / `"GAP_DETECTED"`）と、`items[].run_id`（`state.json.run_id` の投影）の `data.trail_audit.audited_run_ids[]` への包含 | **未監査の検出**: `execution_mode: "overdrive"` の item で、`trail_audit_status` が `UNAUDITED`、または `!data.trail_audit.audited_run_ids.includes(item.run_id)`（同一 `CHG-NNN` の再実行で `run_id` が変わった場合を含む — `trail_audit_status: "VERIFIED"` が残っていても `audited_run_ids` 不包含を優先して `UNAUDITED` 扱い）、または `data.trail_audit` 自体が欠落 → `--dads-warn-border` `#927200` 左帯＋`--dads-warn-bg` `#fbf5e0` 背景で「監査未実施」と表示。`verified_rows` を `0` や「問題なし」と誤表示せず `N/A` 表記。`GAP_DETECTED` / `DEGRADED_SINGLE_VENDOR` はカード上でも上記アラート帯と同配色で表示 |
| 同系統監査（単一ベンダー縮退） | `allowSingleVendorFallback: true` で実装者と監査者のモデル系統が一致した場合、コレクタ（`forge trail-audit`）が `attention_flags[]` に `SAME_FAMILY_AUDIT: ...` を追加し `audit_status` / `trail_audit_status` を `DEGRADED_SINGLE_VENDOR` とする | ピン留めアラート帯で表示し、「`autopilot-full` 自動マージ不可（人間マージ待ち）」を併記（ダッシュボード側で系統を推測しない） |
| `forge trail-audit` 要約 | HTML 生成時（`forge dashboard html` / `GET /`）に `.forge/evidence/` の最新ブリーフを埋込み、SHA-256 を `quality_summary.evidence_digests["ketchup/latest"]` と照合 | Markdown を HTML 変換せず `textContent` のプレーンテキストで表示。ハッシュ不一致・欠落時は非表示にして理由を明示 |
| `forge domain model-check` 状態図 | `forge domain model-check` が生成した平易な Mermaid 状態図（TLA+ / Lean 4 由来）。SHA-256 を `evidence_digests["statechart/<spec-name>"]` と照合 | ①状態・遷移の平易な一覧を `textContent` で常時表示（支援技術向け正本）。②事前レンダリング済み SVG が証跡に存在しハッシュ一致する場合のみ `<img src="data:image/svg+xml;base64,...">` で埋込み（CSP `img-src 'self' data:` の範囲内；ダッシュボード内で Mermaid ランタイムを実行しない）。③`--mutations` 感度証明が未了の状態図には「未較正」ラベルを併記 |

- **親ホスト別**: Claude Artifacts / ChatGPT Sites / Antigravity Side Panel・Artifacts / `$GITHUB_STEP_SUMMARY`（`< 1 MiB` GFM）は同一の `forge-dashboard/v1` スナップショットから描画する。GitHub Step Summary では状態図を GFM の ` ```mermaid ` フェンスとして出力する（描画されない環境でもソースが可読）。`decisions.tsv` の生ファイルや絶対パスを外部公開面に埋め込まず、`evidence` 列はリポジトリ相対パスのみとする。

---

## Part C: ホスト別定期更新・配信アーキテクチャ（Parent-Owned Presentation）

プレゼンテーション面の選択・作成・更新・認証は **必ず起動元の親ホスト（Initiating Parent）** が所有し、子サブエージェントへ委譲したり、モデル名やリポジトリ内テキストからホストを推測したりしてはならない（`MUST`）。スナップショットの `presentation.parent_host`（`codex` / `claude` / `antigravity` / `copilot` / `local`）と `presentation.surface`（`chatgpt-sites` / `claude-artifacts` / `mcp-apps` / `antigravity-artifact` / `github-step-summary` / `github-private-pages` / `local-loopback`）は親ホストが確定した値のみを記録する。

| 起動元ホスト | 標準配信サーフェス | 定期更新・接続方式 | セキュリティ境界（`MUST`） |
|---|---|---|---|
| **OpenAI Codex / ChatGPT** | **ChatGPT Sites**（プライベートサイト） | ChatGPT Desktop App / Web 親セッションで初回 Site 作成後、単一 Node スーパーバイザが 5 秒間隔で `forge-dashboard/v1` を収集し、**隔離ステージング領域**の Worker へプッシュ更新 | `OAI-Sites-Authorization: Bearer <siwc_bypass_token>`（`serviceToken`）と `Authorization: Bearer <FORGE_PUBLISHER_TOKEN>` は **stdin → `0600` Unix ソケット／Win32 ACL Named Pipe 経由でプロセスメモリ内のみ保持**。認証失敗時は終了コード `78`（`CONFIG_AUTH_ERROR`）で停止しパブリック公開へフォールバックしない |
| **Claude（Desktop / Web / Code）** | **Claude Artifacts**（単一プライベート HTML `<= 16 MiB`）または **MCP Apps (`ui://`)** | **MCP `2026-07-28`（Stateless HTTP）または `2025-11-25`（Streamable HTTP + OAuth 2.1 + RFC 8707 + `readOnlyHint: true`）** 準拠の実リモート Read-Only コネクタへ接続（LLM 再推論禁止） | ローカル `.mcp.json` stdio サーバーは公開 Web Artifact から呼出不可。ローカルパスや Bearer 秘密の埋め込み禁止。リモートコネクタ不在時は正直に `connection_state: "disconnected"` を表示し他ホストへ無断フォールバックしない |
| **Antigravity（App `2.0` / `agy` CLI）** | **App**: Side Panel (`aux_pane`) / MCP Apps (`ui://`) / Artifacts；**`agy` CLI**: 認証付ループバック ＋ Artifacts | リポジトリ SHA-256 隔離ループバックリーダー（`127.0.0.1:0`＋認証トークン）＋ Artifact HTML/Markdown 定期更新 | ループバック外バインド禁止。状態は `$XDG_STATE_HOME` / `%LOCALAPPDATA%` のユーザー専用領域へ隔離 |
| **GitHub Copilot / GitHub Actions** | **GitHub Step Summary (`< 1 MiB` GFM)** ＋ **GHEC 専用 Private Pages** ＋ 認証付ループバック | ローカル時は認証付ループバック、PR / CI 実行時は `forge status --format summary`（GHEC で Private Pages 可視性が検証済みの場合のみ静的 HTML デプロイ可） | 出力前シークレットスキャナ必須。**非 GHEC リポジトリでの Pages デプロイを物理禁止（パブリック露出防止）** |

- **Private GitHub Pages GHEC 専用ガード（`MUST`）**: アクセス制限付き Private Pages は GitHub Enterprise Cloud (GHEC) 専用であり、非 GHEC プランのプライベートリポジトリで Pages を有効化するとインターネット全体へ公開される。`forge` は GHEC Private Pages 設定を API で検証できた場合のみ `surface: "github-private-pages"` の静的 HTML 出力を許可し、未確認時は Pages デプロイを拒否する（[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.3）。`overdrive` でもこのガードは緩めない。
- **単一ランタイム CLI 実装**: `forge dashboard start|status|publish --url <https-origin>|build-site|html --parent <claude|codex|antigravity|copilot|local>|stop` として Node `24.22.3+` / `26.13.1+` TypeScript で macOS / Linux / Windows（PowerShell 5.1 & 7）共通実装する。
- **ダッシュボード自体の検証**: 本ダッシュボードも Part A の対象 UI として扱い、4 状態（`default` / `empty` = 空 `items` / `loading` = 初回取得中 / `error` = `data: null`）× 2 ビューポートを Playwright ＋ `@axe-core/playwright` で検証し、A.6 の不変条件 U1〜U4 を満たすこと（INV-24 の検証手段は [07](./07-verification-and-acceptance.md) §2、完了定義は同 §3 Phase 1）。
