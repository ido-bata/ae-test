# 公開 API・互換性契約

`@ido-bata/ae-test` が第三者プロジェクトへ保証する面と、その versioning 規則の正本。
Issue #36 で確定。実機検証の evidence level は [verification.md](verification.md)、
release 手順は [releasing.md](releasing.md) を参照。

## 公開 surface

consumer が import してよいのは `package.json` の `exports` が指す
`dist/index.js` / `dist/index.d.ts` のみ。CLI は `bin.ae-test`（`dist/cli.js`）。
`dist/` 内の他のファイル、`src/`、内部 module は契約対象外。

機械的な固定: `test/tooling/api-surface.test.ts` が runtime export 名（値）の完全一致を
検査し、`scripts/tarball-check.js` が packed tarball 上で公開する全ての
値・型名を import する `types-check.ts` を `tsc --strict` で compile する。
export の追加は minor、削除・改名・意味変更は breaking。型のみの export も
契約対象であり、packed consumer の compile が後方互換を検査する。

### DSL（spec ファイルが使う）

| 名前 | 役割 |
| --- | --- |
| `test(title, fn, options?)` | テスト登録。`options.capabilities` / `options.timeoutMs` / `options.skip` / `options.conformance` |
| `skip(title, fn, options?)` | skip 登録 |
| `expect(value)` | `toBe` / `toEqual` / `toMatchObject` / `rejects` 等の assertion |
| `expectFrame(frame)` | spec context 経由では `SnapshotStore` 不要。単体 export は `expectFrame(frame, snapshots)` で `SnapshotStore` を取る（通常は context のものを使う） |
| `expectPanel(panel)` | `ae.panel(locator)` の handle に対する assertion。`toHaveSize({width,height},{tolerancePx?})` は OS 観測 frame を明示 tolerance で比較、`toMatchSnapshot(name, options?)` は capture original を baseline 比較する。baseline は render と別の `<envKey>/gui/` namespace、capture provenance（vehicle・geometry・backingScale・occlusion・leakage）は `panel-captures/*.json` attachment に記録される。`measure`/`capture` の refusal・unsupported・unavailable は成功に変換されず理由付きで fail する |
| `expectInput(input)` | `ae.input(locator)` の handle に対する assertion（#154）。observe-class query（`identify`/`imeMode`/`compositionObserve`/`clipboard`）は passthrough。`toHaveVerdict(record, verdict)` は audit record の `performed`/`refused`/`indeterminate`/`failed` を比較し refusal code/reason を報告、`toHaveOsImeEvidence(record)` は `tier1b.verdict === "observed"` を要求する — DOM/CDP 値代入や Tier-1a CEP composition では pass しない。verification level は `automated test`、実 OS IME 配送は real-host lane |
| `evidence` | spec context の evidence handle（#157）。`ae.evidence` / `ae.record` の consumer 側: runner が `{testId, runId, suite:"ae-test"}` を `setConsumerRefs` で echo し、`document()` / `consumerRefs()` / `artifacts()` / `join(requestId)` で `ae-a8n.gui-evidence/v1` index を読める。`channelOf(id)` は artifact を `render`/`screen`/`trace`/`index`/`other` に分類し、`requireRenderEvidence(artifact)` は `kind !== "render"` を channel 名付きで拒否する（screen capture や録画を render 正しさの証拠にしない）。`startRecording(scope, options?)` / `stopRecording(id)` は upstream の bounded・gated segment を開始/終了し、body が閉じ忘れた segment は teardown 時に `stopActiveRecordings` が finalize する。index の artifact は report の `artifacts[]` に `evidence/<id>` 名で収集され、収集済み path とは重複しない。evidence surface を持たない host では `EvidenceError("unsupported")` |
| `expectWorkspace(workspace)` | `ae.workspace()` の handle に対する assertion（#155）。observe/listWorkspaces/monitorReport/verifyRestore は observe-class passthrough、switchTo/arrange は gated mutate-gui。`toHaveSwitched`（menu checkmark 確認）、`toHaveArranged`（post-drag verified + frame delta）、`toHaveRestored`（verifyRestore verdict `"restored"` — `"unknown"`/`"mismatch"` は section detail 付きで fail）。workspace XML は read-only 証拠で mutation channel にしない。level: `automated test` |
| `expectTimeline(timeline)` | `ae.timeline(locator)` の handle に対する assertion（#156）。op（`scrub`/`selectRow`/`navigateToKeyframe`/`rows`）は passthrough で `TimelineOpRecord`（verdict・refusal・aimedAt・oracle channel `gui-act+dom-readback`）を返す。`toHaveVerdict(record, verdict)`、`toBeWithinTolerance(record)`（performed + `comp.time` readback が tolerance 内）、`toHaveSelected(record)`（verify readback が selected=true）。`indeterminate`/unread は成功に変換されない。level: `automated test` |
| `readback.createComp(project, options)` | `project.createComp` を1回だけ実行し、operation の send path を共有しない `IndependentReadbackSource` が取得した before/after snapshot と照合する（#183）。戻り値は `{ operation, verdict }` — `operation` は呼出し結果を verbatim に保持（timeout は timeout のまま、UNKNOWN を昇格しない）し、`verdict` は `confirmed` / `refuted` / `unproven` と理由・requestId・epoch・件数を持つ `CompCreationVerdict`。再送はしない。source 未設定・snapshot 取得不可・epoch 不明/世代交代・operation 未トレース・同名 comp 重複は `unproven`、同名 comp の事前存在・不在・属性不一致は `refuted`。verdict は `readback` kind の artifact（`readbacks/readback-NNN.json`）と `TestResult.readbacks` に記録される |
| `toMatchObject` | 部分構造一致 assertion |
| `AssertionError`, `AsyncExpectation` | assertion の error 型・awaitable ラッパ |
| `TestContext`, `TestInfo`, `Fixture`, `RenderedFrame` 等の型 | spec が受け取る context の型。`types.ts` 由来の `TestDeclaration` / `TestResult` / `TestStatus` / `TestFailure` / `TestFn` / `RunSummary` / `SessionFacts` / `Artifact` / `FixtureDigest` / `ConformanceExpectation` と、options 型 `TestOptions` / `FixtureOptions` / `SnapshotStoreOptions` / `RunOptions` / `ImageComparisonOptions`、結果型 `ImageDifference`、readback 型 `IndependentReadbackSource` / `ReadbackSourceFactory` / `ReadbackSnapshot` / `CompCreationVerdict` / `CreateCompReadback` / `ReadbackRecord` / `ReadbackContext` も契約対象 |

### Runner / programmatic API

| 名前 | 役割 |
| --- | --- |
| `run(options)` | `RunOptions` で suite を実行し `RunSummary` を返す。`signal` で中断、`teardownTimeoutMs` / `drainTimeoutMs` で teardown・drain の上限を調整できる。`circuitBreaker` で suite circuit breaker の上限・予算を部分上書きできる（`docs/circuit-breaker.md`） |
| `loadTestFiles(files)` | spec を import して registry へ登録 |
| `registeredTests`, `clearRegistry`, `setDeclaringFile` | registry 操作（通常は CLI 経由で不要） |
| `countByStatus`, `hasFailures`, `exitCodeFor` | 結果集計・exit code 判定 |
| `formatRun`, `formatResultLine`, `formatFailure`, `formatSummary` | 人間向け出力整形 |
| `SnapshotStore`, `TestFixture`, `HostNotOwnedError`, `TestContextRevokedError` | 上級者向け構築要素・error 型 |
| `runSyntheticProbe`, `handleWorkerProbe`, 型 `SyntheticProbeRequest`, `ProbeAuthority` | [合成試験専用の入口](debug-admission.md#synthetic-target-probes)。同一ホストで `fake.version` の配信を確認する。成功しても回収は未確認で、再入場や実機操作を許可しない。 |
| `AE_TEST_VERSION` | パッケージ version 定数 |
| `DEFAULT_TIMEOUT_MS`, `DEFAULT_RESULTS_DIR`, `DEFAULT_BASELINE_DIR` | 既定値の公開定数 |

### Circuit breaker（#149）

| 名前 | 役割 |
| --- | --- |
| `createSuiteCircuitBreaker(limits?)` | 環境破損に対する suite 継続判定（`continue` / `blocked` / `abort`）。runner への配線は #150 |
| `circuitBreakerLimitsFromConfig(config)` | `AeTestConfig.circuitBreaker` を既定値へ merge |
| `defaultFactsForFault(fault)` | fault 分類ごとの保守的な初期 facts（証拠ではない） |
| `DEFAULT_CIRCUIT_BREAKER_LIMITS` | 上限・予算の既定値定数 |
| 型 `EnvFault` / `EnvDamageFacts` / `EnvDamageInput` / `ContinuationDecision` / `ContinuationVerdict` / `ContinuationReasonCode` / `BudgetSnapshot` / `SuiteCircuitBreaker` / `CircuitBreakerLimits` / `AeTestCircuitBreakerConfig` | 判定モデルの契約型。判定表と既定値の根拠は `docs/circuit-breaker.md` |

### 設定・discovery

`CONFIG_FILE_NAME`（`ae-test.config.json`）、`DEFAULT_SPEC_PATTERNS`、
`loadConfigFile` / `findConfigFile` / `discoverSpecs`、型 `AeTestConfig` /
`AeTestHost` / `LoadedConfig` / `ConfigError`。`AeTestConfig.circuitBreaker`
は circuit breaker の上限・予算を部分上書きする（`docs/circuit-breaker.md`）。

### Conformance

`buildConformanceReport` / `writeConformanceReport` / `evaluateCompatibility` /
`envBlockReason` / `hostProvenance` / `loadCapabilityCatalog` と
`Conformance*` / `Compatibility*` / `HostProvenance` 型、schema 定数
`CONFORMANCE_REPORT_SCHEMA` / `CONFORMANCE_RECORD_VERSION` /
`CAPABILITY_CATALOG_SCHEMA`、`ConformanceError`。

## 契約対象の形式

以下は consumer が依存してよい形式。変更は schema version を上げるか
breaking change として扱う。

| 対象 | 形式 |
| --- | --- |
| `ae-test.config.json` | `AeTestConfig` の JSON。未知 key・型不一致は exit 2 |
| baseline tree | `<baselineDir>/<env-key>/<test id>_<name>.{sha256,png}`。GUI capture（`expectPanel().toMatchSnapshot`）は同じ environment key の下の `gui/` サブディレクトリに分離され、render baseline と混同しない。env-key は transport kind +（fake 以外の transport では）OS/arch、さらに host が version を報告した時だけ AE version/build を含み、`[^a-zA-Z0-9._-]` は `-` に潰される。baseline の basename は test id と snapshot name を `_` で連結したもので、`-` を含まない。旧 `<resultsDir>/__snapshots__/` は read-only fallback |
| `report.json` | `ae-test.report/v1`。`RunSummary` の JSON serialization。run 中は各 result ごとに `partial: true` 付きで逐次更新され、最終 write で `partial` が外れる。crash 時に残るのは最後の partial snapshot。`deadline` に run へ渡した絶対 deadline をそのまま echo し、`finishedAtMs` に最終 summary を組み立てた単調時刻を記録する（deadline 未指定なら両方 absent）。`circuitBreaker` に suite circuit breaker の最終 budget snapshot、環境破損を起こした/停止させた result に `continuation`（判定 decision）を持つ（#149/#150、`docs/circuit-breaker.md`） |
| `conformance.json` | `ae-test.conformance/v1`（`--conformance` 時のみ） |
| `<test id>/diffs/*.diff.json` | `ae-test.image-diff/v1`。失敗した画像比較の診断 |
| artifact `kind` | `"render" | "trace" | "attachment" | "diff" | "readback"` |
| CLI exit code | `0` 全 pass/skip、`1` 失敗・timeout・interrupted・blocked・非 OK conformance・選択 0 件、`2` setup 失敗（発見 0 件・不正 flag/config/env・起動前 error）、`130` SIGINT/SIGTERM・overall bound の graceful interrupt・parent 喪失による中断。exit watchdog が発火した場合は run 本来の exit code を保持するが、`0` だった場合は `1` に落とす。overall bound の SIGKILL escalation は signal 死（shell では 137）のため exit code を持たない |

## 実行中の時間制限と中断

- `timeoutMs`（CLI `--timeout` / config / `test()` option）が縛るのは **test body のみ**。session launch と teardown は別の bound を持つ（launch は ae-a8n の transport timeout、teardown は `teardownTimeoutMs`）。
- `RunOptions.deadline` は `monotonicNowMs()` と同じ単調時計の絶対時刻で、`callerDeadlineMs`（通常の launch/body 待機を打ち切り、利用者へ型付き結果を返す時刻）、`stopDeadlineMs`（timeout/中断後に body が settle するのを待つ上限）、`recoveryDeadlineMs`（launch の決着・teardown・報告の上限）を指定する。値は spec load・launch・drain・teardown でリセットされず、`caller <= stop <= recovery` を満たす必要がある。CLI では `--deadline-caller` / `--deadline-stop` / `--deadline-recovery`（いずれも run 開始直前を起点とする相対 ms、3つ一組・同順序必須）で指定でき、runner が起動時に絶対値へ変換する。
- caller deadline は待機を打ち切るだけで、進行中の launch・body・teardown を cancel しない（#189）。打ち切られた処理は **deferred recovery tracker** が同じ run 世代・同じ単調時計の deadline で引き継ぎ、launch 決着 → body drain（stop deadline まで）→ teardown の順に bounded に処理する。`run()` / CLI は caller deadline 時点で結果を返し、tracker は test ごとの output dir に `recovery.json`（schema `ae-test.recovery/v1`）を書く — `report.json` は返却時点の記録のまま上書きしない。`recovery.json` は `deadlines`（3つの絶対時刻）・`returnedAtMs`（**型付き結果が実際に受領可能になった時刻** — suite が最終 `report.json` write 直後に打つ receipt stamp で、tracker の bookkeeping ではない。run が report を書く前に失敗した場合は `null`）・`finishedAtMs`（recovery 終了時刻）・`outcome`（`recovered` / `unrecovered` / `quarantined`）・`events`（単調時刻付きの各段階）を持つ。
- caller-facing の待機（launch・body・drain・teardown の caller 側 wait）は `callerDeadlineMs` ちょうどではなく、run 開始時に一度だけ解決する **headroom** を引いた時刻で打ち切る。headroom は残り caller budget の 1/4（上限 1000ms）で、短い有効な期限にも実行時間が残りつつ、型付き結果の構築・証拠収集・`report.json` の最終 write・呼び出し側への返却も caller deadline の内側で終わらせる。固定の差し引きではないため、caller=1000ms の budget でも launch・body・teardown に約 750ms が残る。budget が既に失効していれば待機窓はなく、run は待たずに型付き失敗で返る。返却される `RunSummary` には receipt stamp が `returnedAtMs` として載る — `run()` が結果を返せる状態になった瞬間の単調時刻で、`deadline.callerDeadlineMs` と直接比較できる（stamp は最終 `report.json` write の後に打つため `report.json` 自体には含まれない）。
- 返却時点の result は回収未完了を正直に示す: `failure.recovery` は `{ delivery: "unknown" | "confirmed", state: "unrecovered", reentry: "blocked", pending: true }` になり、teardown が間に合わなかった pass は `TeardownDeferredError` として failed に落ちる。launch が recovery deadline まで未解決なら tracker が route を quarantine し `outcome: "quarantined"` を記録する。後続テストは起動しない。body の再実行・操作の再送・結果の成功への書き換えは行わない。
- **route 所有権は取得から回収判定まで保持される**（#192）: `session()` は launch 前に route の claim を共有 store へ取得し、run の回収要否が確定するまで保持する — teardown が session の終了を検証できた場合のみ解放し、deferred recovery へ引き継ぐ場合は同じ claim を `phase: "recovery"` と run の deadline 付きで継続する。launch の reject は **fail-closed で分類**する — claim の解放は「host が存在しないことの積極的証明」がある場合に限る: (a) cause chain（循環・深さ打切りのない完全走査）の中に `AfterEffectsNotInstalledError` が `instanceof` で現れる — install 解決は全ての transport/spawn に先行するため、この型は host 接触が無かったことを積極的に証明する、(b) `fake-in-process` transport の reject（in-process fake は実 host を残しえない）。**それ以外は全て保持** — `pendingLaunch()` の `null` は「未開始」と「ownership 証明済み」を区別できないため証拠にならず（record のみが host 残存の示唆として保持方向に働く）、最上位 `TypeError`・例外 `name` 文字列・"nothing was started" の文言（post-bind でも発行される）・readiness 分類を持たない `HostUnavailableError`（pre-spawn と post-connect を型で区別できない）はいずれも発生段階を確定できず解除根拠にしない。未知の error 形状・判読不能な reject（`null`/`undefined`/primitive）・cause chain が辿りきれない/循環するもの・証明と矛盾する証拠はいずれも claim を保持したまま `unreconciled` で settle し、その fixture の再 launch も拒否する — 許可済み管理元が marker を照合・除去するまで新規発行は 0 のままである。hold class（`HostLeftRunningError`/`A8N-AE-005`・`HostQuarantinedError`/`A8N-SEC-001`・`TimeoutError`・`ScriptNotSentError`・readiness 分類付き `HostUnavailableError`・`A8N-UNK-001`）は証拠に関わらず無条件で保持する。deferred recovery が caller deadline 後に受け取った同じ分類の reject も `recovered` ではなく `unrecovered` として記録する。launch 成立後の失敗・異常終了・書込み後続障害でも claim を消さず `unreconciled` として残す — 残った claim こそが次世代を拒否する保留そのものである。store は OS temp dir（既定 `<tmpdir>/ae-test-deferred-recovery/`）の `<routeId>/<claimId>.json`（schema `ae-test.pending-recovery/v2`）で、取得は自分の file を書いてから他の全 entry を走査する — どの保有・検証不能な claim があっても新規取得は自分の file を取り下げて拒否するため、同時取得が両方成立することはない。**存在する claim file はそれ自体が保留** であり、`outcome: "recovered"` を名乗る記録は forged として拒否される（`recovered` の settle は file を消す — 残存 file にその outcome は存在しない）。記録には `testId`・`pid`・`outputDir`・`phase` が必須で、未知 schema・route 不一致・claimId とファイル名の不一致・ownership field 欠落も全て拒否。marker store が読めない・壊れている・claim を受け付けられない場合も **fail-closed で launch 前に拒否** する。pre-#192 の単一ファイル layout（`<routeId>.json`、v1 のみ有効）も読み取り対象に残る。拒否は API・別 CLI プロセスの両方に効き、`RouteAdmissionError`（`failure.admission.reason` に理由と marker path）で返る — 復旧は「closure を確認して marker を消す」operator の判断。`AE_TEST_PENDING_DIR` は vitest 配下でのみ有効な fixture 隔離用で、通常 run では無視されるため対象の排他を store 分岐で迂回できない。例外は managed fake の子プロセスのみで、署名付き grant 検証の完了後に `runSuite` の内部 channel 経由でのみ委譲される — 公開 `RunOptions` に委譲引数は存在せず、通常 run が自己申告で排除を迂回することはできない（#192）。
- launch が recovery deadline を越えて決着した場合も所有権は放棄しない: tracker は `launch-settled-late` / `teardown-late` event を `recovery.json` に追記し、同じ fixture で session を閉じる（outcome は `quarantined` のまま — 遅れて閉じても route は自動復旧しない）。
- timeout または中断で body の待機を打ち切っても、body の promise は cancel できない。runner は `drainTimeoutMs`（既定 5000）だけ settle を待ち、`deadline.stopDeadlineMs` があればその残りまでに切り詰める。caller deadline が先に来た場合は drain 自体を tracker へ移し、`run()` はその時点で返る。それでも未完了なら `failure.bodyStillRunning: true` を記録する。未完了の操作を再送したり、所有権不明の host を操作したり、session を次テストへ再利用したりはしない。
- test が終端状態（body settle・timeout・失敗・中断）に達すると、その test に渡した handle は **revoked** になる。`context.ae` とそこから得た全ての object（`Project` / `Comp` / `Layer` / `Effect` / `Parameter` 等の derived handle を含む）のプロパティアクセス・呼び出し、`fixture.project` / `fixture.attach`、context の `expectFrame`（取得済みの expectation を含む）は以後 `TestContextRevokedError` を投げ、host・results dir・baseline へ新規の作用を及ぼさない。呼び出しの判定は **method 参照を取得した時点ではなく呼び出した瞬間**に行うため、`const set = parameter.set` のように timeout 前に保持した method も revoke 後は拒否される。`expect` と `testInfo` は test 状態を持たないため revoked 後も使える。timeout/interrupted では drain 開始前に revoke されるため、drain 中に settle する body の残りの呼び出しも拒否される。
- revocation が保証するのは **revoke 判定以降の新規 dispatch の拒否**まで。drain 前に dispatch 済みの op と、revoke 判定前に既に queue されていた継続処理は cancel できず teardown と競合しうる（ae-a8n / transport の責務）。body が await せず残した detached な非同期処理（timer・floating promise）は動き続け、revoked error を処理しない zombie は uncaught exception / unhandled rejection で process を落としうる。**JavaScript の任意の非同期処理を完全に cancel する保証はない** — 残留 handle は test code の責務として扱う。ただし CLI は report 出力後に event loop が排出されるかを監視する: unref'd の exit watchdog（既定 grace 2000ms、`deadline` 指定時は recovery deadline 以降まで待機）が発火した場合、残っている resource 名を stderr に報告して exit 1 で終了する（#201）。これは放棄の隠蔽ではなく検出であり、run 結果の report.json はそのまま残る。
- spec ファイルの読み込みには `specLoadTimeoutMs`（CLI `--spec-load-timeout` / config / `RunOptions.specLoadTimeoutMs`、既定 30000ms）と caller の残り待機時間のうち、短い方を適用する（#201）。ファイル単体の上限に先に達した場合は `SpecLoadTimeoutError`・`phase: "load"` の `failed` を記録し、次のファイルに進む。**caller の待機期限に達した場合は、先頭であっても新たな import を始めない。** 期限に達したファイルについて `RunDeadlineError`・`phase: "load"` の `timed-out` を記録し、残りの読み込みを打ち切る。セッションは起動せず、結果の `failure.recovery` は `{ delivery: "not-sent", state: "not-required", reentry: "blocked" }` になる。
- 開始済みの import はキャンセルできない。待機を打ち切った後にモジュールが `test()` を呼んでも、その登録は捨てる。レジストリが `AsyncLocalStorage` で import 元のファイルと実行世代を追跡し、import の完了・失敗・打ち切り時に登録を締め切るため、別ファイルや次の run に登録が混ざることはない。spec の import 外でのプログラム的な登録には影響しない。
- ワンショット経路（公開 `run()` / CLI、追加引数なし）の全 phase は有限の既定 bound を持つ（#201）: spec load ≤ `specLoadTimeoutMs`、launch ≤ ae-a8n の readiness timeout、body ≤ `timeoutMs`、drain ≤ `drainTimeoutMs`、teardown ≤ `teardownTimeoutMs`、report は同期 write、CLI 終了は event loop 排出 + exit watchdog。`TestResult.timing`（`launchMs` / `bodyMs` / `drainMs` / `teardownMs`、単調時計）で phase 別の所要時間を `report.json` から分離して読める — 起動時間と処理・回収時間を混同しない。
- spec やテスト本体の同期処理、レポートの書き込みなどでメインスレッドが止まると、run 内のタイマーは動かない。CLI では別スレッドの監視役が **run 全体の期限**を管理する（#201）。`AE_TEST_OVERALL_TIMEOUT_MS`（既定 30 分、`deadline` 指定時は recovery deadline + 終了猶予）で SIGINT を送り、通常の中断処理（レポートの保存・期限付きの teardown・exit 130）を促す。応答がなければ `AE_TEST_OVERALL_KILL_GRACE_MS`（既定 300000ms）後に、標準エラー出力に書き込まず SIGKILL を送る。強制終了時にレポートの最終更新は保証されず、取得済みの claim ファイルは残る。環境変数の値が不正な場合は起動時に exit 2 になる。
- POSIX ではさらに **parent-death watcher** がある（#201）: CLI 起動時の ppid を記録し、1 秒ごとに `process.ppid` を見る。親が死んで init（ppid 1）へ再親付けされたら SIGINT と同じ interrupt 経路を取る — supervisor が死んだ run が孤児として走り続けない。起動時点で既に ppid 1（container・daemon 配下）の CLI は対象外で、win32 では無効。
- `teardownTimeoutMs` を超えて `session.close()` が応答しない場合、cleanup は `TeardownTimeoutError` として failed になり、後続テストは blocked になる。quit が観測できなかった以上、報告は quit を主張しない。
- `RunOptions.signal`（CLI では SIGINT/SIGTERM）が abort されると、in-flight の test は `interrupted`、未着手の test は `blocked`（理由: run interrupted）になる。launch 中の abort でも launch の決着を待ってから teardown するため、所有者不明の AE は残らない。`deadline` 指定時はその待機も caller deadline で打ち切られ、残りは deferred recovery tracker が `recoveryDeadlineMs` まで引き継ぐ（`deadline` 未指定なら従来どおり launch の決着を待つ）。CLI は中断時に exit 130 を返す。
- `RunOptions.readback` は `context.readback` が使う独立 readback source を指定する（#183）。`IndependentReadbackSource` を直接渡すか、launch 済み session を受け取る `ReadbackSourceFactory` を渡す。source は operation の send path（`transport.invoke` → host script → result file）を共有しない経路で target state を取得する契約で、実装の独立性は consumer 側の責務 — 同じ bridge を読み直すだけの source は証拠にならない。CLI の `--fake-host` では fake アプリケーションモデル（`transport.app.project` の直接読取、kind `"fake-app-model"`）が既定で接続される（#187）。実機 transport では source 未設定のまま `unproven` になる。未設定でも `readback.createComp` は動き、verdict は必ず `unproven` になる。
- spec file の import/登録失敗はその file の `failed` result（`failure.phase: "load"`）になり、他の file の実行は続く。
- `TestResult.status` の `"interrupted"` と `TestFailure.phase` の `"load"` は 0.2.0-beta.2 で追加された。`"blocked"` は host 状態不明に加えて run 中断による未実行も含む。

## 単発処理の計測

`TestResult.timing.bodySettledAtMs` は本体の成功または例外が確定した時刻で、待機を打ち切った時刻ではない。`reclaimedAtMs` は teardown が終了を確認し、通常の予約解放処理を終えた時刻。どちらも同じマシンの `process.hrtime.bigint()` をミリ秒に直した値で、未確認なら省略する。保留中の回収は `recovery.json` で確認する。実機では quit の応答だけでは回収とせず、独立確認がなければ `ClosureUnverified` として予約を保持する。Mac の実機経路は台帳だけでは有効化できない。

`node scripts/oneshot-measure.mjs --runs 10 --run-bound 5000` はビルド済み CLI と fake host の単発試行専用。実行ごとに新しい CLI を使い、10 回連続で除外なし。処理確定から回収、回収から終了、最終レポートの初回観測から終了を分ける。終了が速くレポートを観測できなければその区間は欠測で、ゼロとはしない。各分布には標本数、中央値、最近順位法の p95、最大値を含む。全試行を分母に、完結、回収、拒否、期限超過を別集計する。手動介入は外部観測が必要で、計測器だけでは `null`。失敗時の記録と未解決の予約は `.tmp/runs` に残る。

fake の目標は全件完結・回収、起動と teardown は各 1 秒以内、全体 5 秒以内。1 秒の監視待ちの残留を識別するため、回収後の終了は 500 ms 以内を目安にする。実機は未認定で、この値を転用しない。[過去の観測](verification.md)の通常時 21.7〜38.3 秒と cold 時の 180 秒超過を基に、資格成立後の初回は cold 3 件と通常 10 件を別集計し、完結の目標をそれぞれ 180 秒、60 秒とする。各群とも全件回収、手動介入ゼロを要求する。拒否・中断を除かず、少数の試行から一般の成功率を推定しない。安全上の停止条件が成立したら以後は実行せず、未実施数を明示する。

## Host provenance と証拠分類

`report.json` / `conformance.json` は session の provenance（transport kind、
real host の OS/arch、AE version/build、host script の宣言 method、fixture の
SHA-256、uid/audit session id）を記録する。host ownership の refusal
（`HostNotOwnedError`）は `failure.ownership` に `kind`（`attached` /
`unknown`）・`evidence`・拒否時 `close()` の結果 `quit` / `quitReason`、
close 自体が失敗した時は `closeError` を構造化して残す。`quit` は「session が
host を quit させたか」であり host の生死の証明ではない: `unknown` かつ
`quit: false` は「起動したかもしれない AE が残っている可能性」を意味する。証拠は
`fake-only` / `verified on real host` / `unknown` に分類され、fake host の
green を real host の verified と読み替えてはならない
（[verification.md](verification.md) の taxonomy が正本）。

`in-ae-receiver` transport の session は `session.receiver` に receiver
provenance facts を記録する（#216）: bind した receiver instance、
transport が attest した platform、plug-in version と executable
digest、宣言した ownership mode、owned route の AE/watchdog pid。
`provenance` は fixture が session bind 中に attestation を読んで下した
判定で、`real` は ownership mode が route と一致・instance bind・
platform がこのマシンと一致・plug-in digest が SHA-256 形式・local
execution・（owned route では）owned pid の報告、の全てを満たす時だけ。
transport の自己申告 `kind` だけでは昇格しない。conformance record の
`env.receiver` に同じ facts が残り、`hostProvenance` はこの記録済み判定
だけを見る — `host: "real"` 宣言の下で `provenance` が `unknown` または
facts 欠落（#216 以前の record 形状）なら classification は UNKNOWN の
まま `conformance-expectation-mismatch` で fail する。

### Capability evidence の粒度

conformance record の `result` / `classification` / `verification` は **test
record に対する判定**であり、`capabilityIds` はその test が evidence を
提供する対象の **宣言**である。test が PASS したことは「宣言した全
capability が個別に実機検証された」ことを意味しない — test 内で実際に呼ば
れた operation と宣言の一致は spec 作者の責任であり、report はそれを機械
的に証明しない。capability 単位の coverage は「その capability を宣言し、
かつ real host で PASS した test の和集合」として読む。個別 operation の
独立した実機保証が必要な場合は、capability ごと（または検証したい operation
ごと）に test を分割する。

## 依存ポリシー

- `@ido-bata/ae-a8n` は exact version pin（例 `0.7.0`）。
  `TestContext.ae` の型は ae-a8n の型をそのまま露出するため、ae-a8n の
  breaking change は ae-test の breaking change として扱い、pin 更新と
  同一 release で取り込む。range 指定・`latest` は使わない。
- Node `>=22`、package manager は npm（`package-lock.json`）。

## Semver / release 規則

- `0.x`（alpha/beta）: 公開 surface・形式は上記契約に従うが、beta までは
  breaking change を beta release に集約してよい。各 beta の CHANGELOG に
  migration 情報を記す。
- `1.0.0` 以降: breaking change は major のみ。feature は minor、修正は patch。
  pre-release（`-beta.N` 等）は対応する release に対する前段階で、
  stable と同じ契約を目指すが breaking を含みうる。
- schema version（`ae-test.report/vN` 等）を上げる変更は breaking。
- deprecated 化は minor で予告し、次の major で削除。

## サポート表明

公開が保証する実行環境は、実機 E2E の証拠がある範囲に限定する。

| 環境 | 状態 |
| --- | --- |
| macOS arm64 + After Effects 2026（build 26.5x89 / 26.5.3x9） | 手動実機 run の記録あり。1.0.0 release candidate で packed consumer が 2 run PASS（snapshot 記録→比較、`cleanup.status=ok` / `quit=true`）。対象 SHA と tarball shasum は `docs/verification.md` 参照。他の AE 2026 build は未検証 |
| Windows | **非サポート**。実機証拠なし。Issue #15 の leftover/ownership 問題が残る |
| その他の AE version / OS | 未検証。動作を保証しない |

fake host での CI green は harness の証拠であり、After Effects の動作証明ではない。
