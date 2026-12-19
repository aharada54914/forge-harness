# App　API・業務状態・非同期処理

利用者の権限、APIの入出力、許可する状態遷移を確認します。外部サービスが処理を受け付けた直後に通信が切れた場合でも、再送で二重登録にならないかを試します。結果が分からないときは、再送前に保存先を照会してください。

```sh
node bin/forge-pb.mjs assess app --input examples/app.json
```

API契約、操作権限、状態遷移、外部サービスへの送信を変えるときに使う。最初に、誰が何を確定できるか、成功応答を受けた時点で何が未完了かを整理する。非同期なら、外部が受理した直後の応答消失と、到達前の障害を分けて試す。

## 入力と確認方法

[解析ジョブの例](../examples/app.json) を参照。既存仕様から期待値を用意し、隔離環境で操作した結果を別途採取する。1入力は単一API操作。シナリオごとにデータを隔離する。

| 項目 | 内容 |
|---|---|
| operation | method、path、成功時の必須トップレベル項目と型を表す responseFields、許可ロール allowedRoles（空は公開）、永続状態の遷移ペア transitions、外部更新の有無 external |
| baseline | 旧契約がある場合の method、path、responseFields。同一経路の変更、必須応答項目の削除・型変更を検出 |
| cases | 各期待値の一意な id、role、HTTP status、開始 from、完了 to、外部確定件数 effects（0か1）。非公開なら拒否ケースも用意 |
| observations | id、role、status、成功応答 body、永続状態列 states、業務更新件数 writes、外部保存先で確認した effects、時系列の events。拒否は401・403・404のうち指定した応答で副作用ゼロ |
| events | 送信 send または照会 lookup を kind に記録。result は committed、absent、unknown。key は匿名化した再送キー、payload は要求内容の指紋。実データを入れない |

応答型は string、number、integer（安全な整数）、boolean、array、object、null。照会の absent は、先行要求が後で確定する余地がないと保証できる場合だけに使う。結果整合の検索で一時的に見つからない場合は unknown を保ち、再送前に照会する。確定済み操作の外部再送は不合格。内部で過去の応答を再利用する場合は外部送信に数えない。

## 限界と次の観測

この判定器は契約と記録の整合性を見る。実サービスの観測・署名検証、完全なOpenAPI互換判定、複数キーにまたがるトランザクションの検証は別途必要。特に再送キーの保持期限、同一キーへの異なる要求、取消競合、順序逆転、実機からの再試行は影響に応じて既存テストへ追加する。ローカル検証は `node --test test/app.test.mjs`。
