# Suite circuit breaker / 復旧継続の判定モデル

Issue #149（Parent: #143、上流 program: ae-a8n#337 US-A5）の設計正本。
実装は `src/circuit-breaker.ts`、設定境界は `ae-test.config.json` の
`circuitBreaker` キー。#150 で runner lifecycle（`src/runner.ts`）へ配線済み。
fault injection による検証は #151 の範囲。

## 目的

1テストの AE 異常で無関係な後続テストを止めない一方、環境が壊れ続ける場合は
有限時間で理由付きに離脱する。その判定を、証拠が揃った事実だけから行う
純粋な決定モデルとして固定する。

## 判定の型

`assessEnvironmentDamage` は環境破損イベントごとに `ContinuationDecision` を返す。

| verdict | 意味 |
| --- | --- |
| `continue` | 復旧を 1 回試行し、suite を継続してよい |
| `blocked` | 自動化が安全に判断できない。人間の判断・操作または証拠の補完が必要。suite は停止せず保留する |
| `abort` | suite circuit breaker が開いた。run を理由付きで離脱する |

`reason` は機械可読コード（`ContinuationReasonCode`）。`detail` は人間向けの
説明であり、consumer は `verdict` / `reason` で分岐する。

## 判定表

評価順は固定であり、先に成立した行が勝つ。

1. `evidenceComplete === false` → `blocked` / `evidence-unavailable`。
   他のどの事実よりも先に評価し、証拠不足を推測で埋めない。
2. 致命的事実（いずれか `false` で `abort`）。優先順は次のとおり:
   - `attributed === false` → `unattributed-damage`（帰属不明）
   - `isolatable === false` → `unisolatable-damage`（隔離不可）
   - `authorized === false` → `authorization-missing`（認可不足）
   - `retryMeaningful === false` → `retry-pointless`（確定的再試行無意味）
   - `fixtureRestorable === false` → `fixture-unrecoverable`（fixture 復元不可）
3. `needsHuman === true` → `blocked` / `needs-human`。
4. 予算ゲート（`abort`）。優先順: 連続破損 → 総復旧回数 → 総復旧時間 → 残余期限。
5. すべて通過 → `continue` / `within-limits`。この verdict は復旧試行 1 回を
   確定したものとして `totalRecoveries` を即時計上し、実測時間は
   `recordRecovery(durationMs)` で後から加算する。

通常の Assertion 失敗は環境破損ではない。`noteCleanTestCompletion()`
（pass・Assertion 失敗の双方）で連続カウンタのみ reset され、suite 全体の
予算は消費されない。連続カウンタ reset でも総予算は消費したまま、という
Issue の要求どおりである。

## 上限・予算と既定値

| 設定 | 既定値 | 意味 |
| --- | --- | --- |
| `maxConsecutiveEnvironmentDamage` | 3 | 連続して復旧継続してよい環境破損の回数。到達したイベントで `abort`（既定では最大 2 回の連続復旧） |
| `maxTotalRecoveries` | 8 | suite 全体で試行できる復旧の総回数 |
| `totalRecoveryTimeBudgetMs` | 900000 (15分) | 全復旧試行の合計 wall-clock 予算 |
| `minRemainingDeadlineMs` | 60000 (1分) | もう 1 回の復旧を正当化するために、最も厳しい operation/session/test scope の残余期限が必要とする下限 |

既定値は Issue の「初期候補 2〜3、測定で固定」に従い暫定値である。
連続上限は復旧 1 回あたり terminate/rebuild/relaunch の実コスト（数十秒〜
数分）を考えると、3 連続の環境破損は「回復しない環境」と見なして早期離脱
するのが証拠保全上も合理的、という判断で 3 を採用した。#151 の fault
injection suite で各 fault の実測コストを取り、必要なら改訂する。

`remainingDeadlineMs` は呼び出し側が operation/session/test の最も厳しい
残余期限を計算して渡す。未指定なら期限ゲートは評価しない（「不明」を
「十分」と読み替えない設計ではなく、期限が関与しない呼び出し経路のための
省略可能入力である）。#150 が ae-a8n の deadline 契約から算出する。

## 設定境界

`ae-test.config.json` の `circuitBreaker` キーが公開設定面である。

```json
{
  "circuitBreaker": {
    "maxConsecutiveEnvironmentDamage": 3,
    "maxTotalRecoveries": 8,
    "totalRecoveryTimeBudgetMs": 900000,
    "minRemainingDeadlineMs": 60000
  }
}
```

- 未指定フィールドは既定値を使う（部分上書き）。
- 0 以下・非数・未知キーは `ConfigError` で setup 時に拒否する。
  `createSuiteCircuitBreaker` / `circuitBreakerLimitsFromConfig` に直接渡す
  場合も `RangeError` で同じ検証を行う。誤設定は suite 途中ではなく
  開始時に顕在化させる。
- `minRemainingDeadlineMs` のみ 0 を許す（期限チェック自体を実質無効化
  する明示的な選択として）。

## runner への配線（#150）

`run()` は test ごとに 1 session を fresh に立ち上げる構造のため、「復旧」
の実体は**次テストの新規 launch そのもの**である。判定モデルは結果を見て
継続可否を決め、実際の健全性は次テストの launch が検証する（所有権・
transport の確認は ae-a8n 側の契約であり、ae-test は再実装しない）。

### 環境破損として認識する信号

runner が証明できるものだけを damage として扱う:

| 信号 | facts | verdict |
| --- | --- | --- |
| `cleanup.status === "failed"`（teardown 失敗） | `isolatable:false` 等 | `abort` / `unisolatable-damage` — host の状態が説明不能で、後続テストが清浄な環境を得ることを証明できない |
| `failure.phase === "launch"` かつ `ownership` なし | 全て true | `continue` — session 未開始なので次の fresh launch が bounded な復旧試行になる |
| 同上かつ `failure.ownership` あり（attached/unknown） | `attributed:false` | `abort` / `unattributed-damage` — 他人の AE に対する継続はあり得ない |

body の失敗（Assertion・timeout・host error）は damage に数えない:
teardown が host を閉じられた時点で清浄性は証明済みであり、次テストは
どのみち fresh session を得る。検出面の拡大は #151 の fault injection の
範囲。

### 継続・遮断・記録

- `continue` → 後続テストは通常どおり実行。`totalRecoveries` を 1 計上し、
  次テストの launch が settle するまでの実測時間を `totalRecoveryMs` に
  加算する（`onLaunchSettled` hook。launch 失敗も settle として計時）。
- `abort` / `blocked` → `continuationHalt` を設定し、以降の全テストを
  `blocked` で報告（理由は旧来の "did not clean up" / "could not start a
  session" 接頭辞を保持し、breaker の verdict/reason/detail を付記）。
  新しい status は作らない。
- damage を起こした result と、halt で blocked になった result の双方に
  `continuation`（判定全体: verdict/reason/detail/fault/budget snapshot）
  を記録し、`RunSummary.circuitBreaker` に最終 budget を残す。
- pass・Assertion 失敗・timeout・skipped 以外の通常結果は
  `noteCleanTestCompletion` で連続カウンタのみ reset する。

### 残余期限の proxy

`remainingDeadlineMs` には**次に実行可能なテストの実効 body 予算**
（`timeoutMs` → run 既定 → `DEFAULT_TIMEOUT_MS`）を渡す。skipped は読み飛ばし、
conformance catalog で blocked になる宣言も予算計算には含める（残り作業を
過小評価する方向が unsafe なため）。より精密な per-scope deadline の
配線は今後の課題。

## 上流契約との対応

入力の語彙 `EnvironmentFault` は ae-a8n #342 の anomaly 分類
（`known-safe-modal` / `expected-modal` / `human-required-modal` /
`unpressable-dialog` / `unknown-modal` / `process-gone` /
`host-unresponsive` / `comms-lost` / `host-busy` / `cep-anomaly` /
`unknown`）に揃えてある。ae-a8n 0.7.0 では分類器自体は公開 export されて
いないため、consumer 側の語彙としてここに固定し、#150 が supervision
report（`ae-a8n.supervision/v1`、#341）・error 診断・trace 証拠から写像する。

`defaultFactsForFault` は fault ごとの保守的な初期値を提供するだけであり、
証拠ではない。#150 は実証拠で個別フィールドを上書きする。特に:

- `unknown-modal`（未計測の blocking window）は upstream で quarantine
  されるため `attributed: false` — 帰属不明として `abort` になる。
- `human-required-modal` / `unpressable-dialog` は計測済みだが人間の決定が
  必要なため `needsHuman: true` — `blocked` になる。
- `unknown` は証拠不完全として `evidenceComplete: false` — `blocked`。

## 非目的

- fault injection による検証（#151）
- パネル・IME・workspace・録画など GUI 縦切り（#152〜#157、上流 ae-a8n
  #343〜#346 の公開待ち）
- ae-a8n 側の復旧・supervision 実装の再実装（層化ルール: ae-test → ae-a8n
  → After Effects を迂回しない）
