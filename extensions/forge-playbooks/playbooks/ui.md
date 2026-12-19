# UI　利用者の作業を端末ごとに確かめる

デジタル庁デザインシステム（DADS）を参考に、使う部品、情報の順序、文字と背景のコントラスト、ボタンの操作領域を確認します。キーボードで主要な操作を最後まで行い、エラーから復帰できるかも試します。Power Appsやスマートフォンの実機確認には、対象の端末で得た記録を使います。

```sh
node bin/forge-pb.mjs assess ui --input examples/ui.json
```

画面・情報構造・文言・操作経路の変更に使う。利用者の役割、最初の画面、達成すべき結果、対象端末を決める。文言だけの修正なら該当状態の読みやすさと主操作への影響に絞る。刷新では同じ作業を試作間で比較し、所要時間・誤操作・回復に要した手数を残す。見た目を維持する移植では同じ状態の変更前後も比較する。

## 入力と判定

[合成例](../examples/ui.json) を参照。プラットフォーム、ビルド、確認すべき状態・端末・部品は計画側で管理する。観測結果に合わせて対象を減らさない。

| 入力 | 確認すること |
|---|---|
| platform、build | web、native、powerapps のどれかと成果物を特定する版 |
| flow、states | 役割、主作業、遷移順、表示と読み上げの順、完了、状態ごとの操作結果。更新時は保存先からの再取得も必要 |
| components、reading、boundaries | DADSの部品ID、読み物の有無、区別に必要な境界の有無。部品の直接・間接依存も選定する |
| web.samples | 通常の文字 text、読み物 reading、必要な枠線 boundary、ボタン領域 target の各観測。状態ごとに採取する |
| reviews | assess が返す metrics.reviewRules ごとに id、build、trace、passed を記録。観測方法は [21項目の参照表](../profiles/dads-policy.json) を開く |
| requiredDevices、devices | 計画で決めた実機のIDごとに、主作業・版・プラットフォーム・OS・実機区分・記録・成否を照合。実機が不要なWebだけ空配列を許容 |

Webでは文字と背景の比率4.5以上、必要な境界3以上、読み物の行高1.5倍以上、ボタンの縦横44 CSS px以上を測る。本文・UIが16 CSS px未満なら個別規定と例外を確認する。焦点の見え方、文字200%時の操作、入力中のラベル、誤りの直し方を実際に確認する。Power AppsやネイティブではCSSから推測せず、対象環境で同等の項目を確認する。

## ブラウザでの採取例

Playwrightを使用している案件で、対象画面を開いた後に実行する。実際のセレクタに合わせる。

```js
import { observeWeb } from './src/domains/ui-probe.mjs'
report.web = await page.evaluate(observeWeb, {
  build: report.build, trace: 'run-42/edit',
  selectors: { reading: 'main article p', text: 'main label, main button',
               target: 'main button', boundary: 'main input' }
})
```

通常のCSSボックス、単色のsRGB前景・背景、境界の上辺を対象にする。測定不能や対象なしは未確認とする。重なり、疑似要素、枠線の外側、実際のタップ可能範囲は手動でも点検する。trace は匿名化した操作記録への参照。検査は申告された観測値と参照の整合性のみを確認する。実機や証跡の真正性は別途、実行元で検認する。合成例は実機での成功やWCAG適合を示さない。

出典は [デジタル庁デザインシステム β版](https://design.digital.go.jp/dads/) v2.18.4。指針とHTMLサンプルの部品依存情報を本検査向けに編集・加工した。8px間隔や主操作の右下配置を全案件に強制しない。
