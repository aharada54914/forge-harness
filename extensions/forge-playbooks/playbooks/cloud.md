# Cloud　構成・費用・可用性の判断

Azureのwhat-ifやAWSのChange Setを使って、削除や置換、見積もりの不明点を調べます。月額予算、障害を分離できる範囲、復旧時間とデータ損失の許容範囲を比べてください。配備後は実際のアプリの権限で読み書きと拒否の両方を確かめます。

```sh
node bin/forge-pb.mjs assess cloud --input examples/cloud.json
```

基盤、実行権限、可用性や月額が変わる場合に使う。設計では既存基盤、ピーク負荷、機密境界、必要な障害分離、停止時間とデータ損失の許容値を確認する。判断が変わるならサーバーレス、コンテナ、常時稼働の構成を代表負荷と復旧方法で比較する。新たな依存先が判明したら観測範囲を更新する。

## 使い方

[合成例](../examples/cloud.json) を参照。対象ごとに一つのJSONを渡す。入力の段階は実際の依頼と照合する。設計だけの結果から配備やリリースの成否は判断できない。

| phase | 入力 | 検査 |
|---|---|---|
| design | provider は azure か aws。architecture、cost、objectives | 選定理由と障害分離数、月間数量×単価の合計と予算、可用性と最小観測期間、RTO・RPOの数値 |
| preview | 上記と preview | 削除・置換を失敗とし、未評価や条件付き置換は判断保留。対象を明確化して再試験 |
| postdeploy | 上記と target、observation | 成果物・環境・実行ID、稼働率と復旧訓練、許可時2xxと読戻し、権限不足の403と書込みゼロ、監視発火 |

## 差分データの準備

- Azure の [Bicep what-if](https://learn.microsoft.com/en-us/azure/azure-resource-manager/bicep/deploy-what-if) から status と changes を抽出する。REST応答なら properties 内の変更と診断を取り出す。Ignore、Deploy、Unsupported、影響不明の変更は保留対象。展開制限に起因する欠落を調査する。
- AWS の [DescribeChangeSet](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DescribeChangeSet.html) の実行前スナップショットを使用する。Status は CREATE_COMPLETE、ExecutionStatus は AVAILABLE。全ページを結合し、末尾に NextToken がないことを確認する。Changes の各 ResourceChange には LogicalResourceId と Action が必要。Modify では [Replacement](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_ResourceChange.html) も必要。子の変更セットがある場合は別途精査する。
- 両社とも差分全体を確認できたときのみ、収集側が preview.complete に true を付ける。空の差分は保留。配備後は同じ成果物の実行前差分を参照し、Forge側で由来、時刻、対象と署名を照合する。

## 限界と復旧

この検査は入力証拠の整合性を評価する。料金表、実環境や署名は照会しない。例の単価は架空。割引、無料枠、転送量、監視、バックアップ、税は必要に応じて同一通貨で別項目に換算する。可用性は観測時間内の集計値であり、将来の保証ではない。監視試験は隔離環境で行う。適用中・成否不明なら照会してから再開する。破壊的な移行は復元試験を伴う個別の計画として扱う。
