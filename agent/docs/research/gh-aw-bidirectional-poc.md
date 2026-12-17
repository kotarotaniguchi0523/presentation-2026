# Phase 0 技術調査: gh-aw 標準ハーネス × Claude Code 双方向ストリーミング × Durable Engine

> Claude Code 時代の調査です。双方向ブリッジの構成は Pi（`pi --mode rpc`）に引き継ぎました: [`pi-migration.md`](./pi-migration.md)

- 調査日: 2026-11-28 (JST)
- 対象上流バージョン: `github/gh-aw` `v1.4.1`（prerelease, 2026-11-28 公開、`gh aw compile --strict` 実測検証済み。なお直近の非 prerelease 安定版 `v1.2.2` は `engine.behaviors` 未対応であることを実測確認）
- 参照した上流ファイル:
  - `pkg/workflow/claude_engine.go`
  - `pkg/workflow/engine_durable.go`
  - `pkg/workflow/engine_durable_sessions.go`
  - `pkg/workflow/engine_durable_artifacts.go`
  - `pkg/workflow/behavior_defined_engine_durable.go`
  - `pkg/workflow/sandbox.go` / `pkg/workflow/sandbox_validation.go`
  - `actions/setup/js/claude_harness.cjs`
  - `actions/setup/js/process_runner.cjs`
  - `actions/setup/js/durable_artifact.cjs`
  - `actions/setup/js/durable_native_session.cjs`
  - `actions/setup/js/aw_context.cjs`

---

## 1. 最重要技術課題への確定回答（ソースコード実測）

仕様書 §0・§6 で定義された最重要課題:

> gh-aw 標準ハーネスとネイティブセッション継続を維持したまま Claude Code との双方向通信を実現できるか？

### 結論（事実ベース）

1. **組み込み `engine: { id: claude, durable: { retention-days: 90 } }` 単体では、実行中の双方向入力（追加指示・即時中断）は実現できない。**
   - `pkg/workflow/engine_durable_sessions.go` の `sessionDurableExecutionPlan`（L45-47）は、組み込みエンジンに対して `engine.command`・`engine.driver`・`engine.harness` のすべてをコンパイルエラーで拒否する:
     ```go
     if config.Command != "" || (config.Driver != "" && !builtinPiDriver) || config.HarnessScript != "" {
         return nil, fmt.Errorf("engine %q durable execution does not support custom commands, drivers or harnesses", engine.GetID())
     }
     ```
   - `actions/setup/js/claude_harness.cjs`（L659-681）は `process_runner.cjs` の `runProcess()` を呼び出し、`stdin` に初回プロンプト（またはリトライ時の `CLAUDE_RESUME_PROMPT`）を一度書き込んだ直後に `stdin` を EOF で閉じる（`process_runner.cjs` L65-66）。実行中に外部から stdin へ追記する公開フックは存在しない。
   - `pkg/workflow/claude_engine.go`（L252-309）は `--output-format stream-json --verbose` を付与するが、`--input-format stream-json` や `--include-partial-messages` は既定では付与しない。
   - **片方向（出力のみ）であれば**、組み込み `engine: claude` + `engine.durable` に `engine.args: ["--include-partial-messages"]` を渡し、ホスト側 Relay（`pre-agent-steps` で起動）が `/tmp/gh-aw/agent-stdio.log` を tail して DO へ転送することは可能。しかし**実行中の追加指示と即時割り込みは不可能**である。

2. **現行 `gh-aw v1.2.2` の標準機能だけで「AWF + MCP Gateway + Safe Outputs + Artifact ベース Durable セッション継続 + 双方向ストリーミング」をすべて成立させる正当な経路が存在する: `BehaviorDefinedEngine`（共有インポートカスタムエンジン定義）+ `behaviors.durable` + ホスト側 Trusted Relay + スコープ限定 Unix Domain Socket マウント。**
   - `pkg/workflow/behavior_defined_engine_durable.go`（L11-68）は、共有定義されたエンジンが `behaviors.durable` を宣言している場合、`engine.durable: { retention-days: 90 }` を正式に受理し、以下をコンパイラが自動生成する:
     - `Restore durable workflow state`（`durable_artifact.cjs` の `restoreCheckpoint`）
     - `aw_context.continuation_run_id` の厳格検証（同一リポジトリ・同一 Workflow・同一ブランチ・非 Fork・完了済み Run・期限切れ/欠損時は別会話へフォールバックせず明示エラー）
     - `Stage durable session files` → 秘密情報リダクション → `Validate durable checkpoint artifact` → `Upload durable checkpoint artifact`
     - ハーネスへ `GH_AW_DURABLE_STORAGE=artifact` / `GH_AW_DURABLE_RESUMED` / `GH_AW_DURABLE_PARENT_RUN_ID` を注入
   - `pkg/workflow/sandbox.go`（L89）の `sandbox.agent.mounts` は `"source:destination:mode"` 形式で AWF コンテナへ明示的なマウントを渡せる（例: `"/tmp/gh-aw/relay:/tmp/gh-aw/relay:rw"`）。
   - これにより、以下の信頼境界を維持したまま双方向通信できる:
     - **ホスト側 Trusted Relay**（`pre-agent-steps` で起動、AWF コンテナ外）:
       - GitHub Actions OIDC トークンを取得・更新し、Cloudflare Worker へ認証済み WebSocket 接続する。
       - OIDC 環境変数（`ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN`）および Worker URL の認証情報はホスト側に閉じ込め、AWF コンテナ内へ渡さない。
       - `/tmp/gh-aw/relay/ipc.sock`（Unix Domain Socket、パーミッション制限）で AWF 内のハーネスと改行区切り JSON（NDJSON）のみを交換する。
       - 送信前に機密パターン・生内部ログをフィルタし、DO ACK 確認まで有限バッファで再送制御する。
     - **AWF コンテナ内ハーネス**（`behaviors.durable.harness-script`）:
       - `CLAUDE_CONFIG_DIR=/tmp/gh-aw/agent/durable-sessions/claude` を設定。
       - `GH_AW_DURABLE_RESUMED === "true"` の場合、復元された `session.json` から厳密な UUID を読み取り `--resume <sessionId>` を付与（欠損時は別会話へフォールバックせず即座にエラー終了）。
       - Claude Code CLI を `--print --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages --verbose --strict-mcp-config --mcp-config "$GH_AW_MCP_CONFIG" --permission-mode dontAsk` で起動。
       - stdout の stream-json イベント（`stream_event` の `content_block_delta`、`assistant`、`user` replay ACK、`result`、`system` init の `session_id`）を解析し、テキスト差分とセッション ID 確定のみを IPC ソケット経由でホスト Relay へ送る。
       - ホスト Relay からの追加指示を stdin の JSON 行（`{"type":"user","message":{"role":"user","content":...}}`）として書き込み、`--replay-user-messages` で Claude Code 側が受理したことを stdout エコーで観測して `model_accepted` ACK を返す。
       - 中断要求に対しては Claude プロセスグループへ `SIGINT` を送り、停止を確認して結果を報告する。

---

## 2. 選択肢の比較とトレードオフ（仕様書 §6.3 項目 5 準拠）

| 観点                                                                                    | 案 A: 組み込み `claude` + `durable`（改変なし）               | 案 B: 共有定義 `claude-interactive` + `behaviors.durable`（現行採用）                                    | 案 C: 上流 `gh-aw` 組み込み `claude_harness.cjs` への IPC フック追加 PR（推奨上流提案） |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `gh aw compile --strict` 互換性                                                         | 即時対応                                                      | **即時対応（v1.2.2 実測検証済み）**                                                                      | 上流マージ待ち                                                                          |
| `engine.durable`（`aw_context.continuation_run_id`）                                    | 対応                                                          | **対応（`behaviors.durable` 契約）**                                                                     | 対応                                                                                    |
| AWF ネットワーク隔離 + MCP Gateway + Safe Outputs                                       | 対応                                                          | **対応**                                                                                                 | 対応                                                                                    |
| リアルタイム出力ストリーム                                                              | `engine.args: ["--include-partial-messages"]` + log tail で可 | **対応（低遅延 IPC）**                                                                                   | 対応                                                                                    |
| 実行中の追加指示（stdin 注入）                                                          | **不可**                                                      | **対応**                                                                                                 | 対応                                                                                    |
| 実行中のモデル/ツール中断                                                               | **不可（Workflow Cancel のみ）**                              | **対応（SIGINT + 状態報告）**                                                                            | 対応                                                                                    |
| 組み込み Claude Go 側の細かい Bash allowlist 自動合成・AWF モデルルーティング・リトライ | 標準で利用可                                                  | **一部失う**（定義側で明示的に `--allowed-tools` / `--disallowed-tools` / 固定モデルを指定する必要あり） | 100% 維持                                                                               |
| 同時複数会話の並列実行                                                                  | **制約あり**（下記 §3 参照）                                  | **制約あり**（下記 §3 参照）                                                                             | 上流で per-conversation concurrency 拡張可                                              |

---

## 3. ソースコード実読で判明した重要制約（仕様書へのフィードバック）

1. **`engine.durable` と `concurrency:` の競合（`pkg/workflow/engine_durable.go:87-89`）**
   - `gh-aw` はチェックポイント公開の直列化のため、`engine.durable` 有効時にユーザー定義の `concurrency:` を禁止している:
     ```go
     if data.Concurrency != "" || data.EngineConfig.Concurrency != "" {
         return errors.New("engine.durable manages workflow concurrency; remove explicit concurrency settings to serialize checkpoint publication")
     }
     ```
   - 影響: 同一 Workflow ファイルで複数会話を同時並列実行すると、GitHub Actions 側でキュー待ちになる。単一ユーザー利用の初期 MVP では許容可能だが、複数会話の同時並列実行が必要になった場合は、上流へ `durable.concurrency-scope: conversation`（または `aw_context` ベースのグループ化）を提案する必要がある。

2. **`aw_context` の受け渡し仕様（`actions/setup/js/durable_artifact.cjs:76-84`）**
   - `workflow_dispatch` の `inputs.aw_context` に JSON 文字列を渡す。
   - **重要**: `aw_context` を一切渡さないと、gh-aw は「同一ブランチの直近の成功 Run」を自動復元してしまう（仕様書 §8.1 で禁止している挙動）。
   - **対策（確定）**:
     - **新規会話（fresh dispatch）**: `aw_context` に `{"caller":"gh-aw-generative-agent","conversation_issue":<N>}` のように `continuation_run_id` を**含まない**有効な JSON オブジェクトを必ず渡す。`durable_artifact.cjs:109-111` により「`inbound` あり & `continuation_run_id` なし → 新規セッション開始」が保証される！
     - **継続会話**: `aw_context` に `{"continuation_run_id": <lastCheckpointRunId>}` を渡す。該当 Run のチェックポイントが欠損・期限切れ・別ブランチの場合は `durable_artifact.cjs:137-140` が明示エラーで停止し、別会話へ混入しない。

3. **Claude Code CLI のセッション永続化パス（`pkg/workflow/engine_durable_sessions.go:23-24, 152-153`）**
   - `CLAUDE_CONFIG_DIR=/tmp/gh-aw/agent/durable-sessions/claude`
   - 永続化対象ファイル/ディレクトリ:
     - `/tmp/gh-aw/agent/durable-sessions/claude/session.json`
     - `/tmp/gh-aw/agent/durable-sessions/claude/projects`
     - `/tmp/gh-aw/agent/durable-sessions/claude/tasks`
     - `/tmp/gh-aw/agent/durable-sessions/claude/todos`

4. **`--replay-user-messages` によるモデル受理確認の厳密化**
   - Claude Code CLI 公式リファレンス（`code.claude.com/docs/en/cli-reference`）で確認:
     - `--input-format stream-json` + `--output-format stream-json` + `--include-partial-messages` + `--replay-user-messages` + `--verbose`
     - `--replay-user-messages` は stdin から受け取ったユーザーメッセージを stdout へ再送出するため、仕様書 §5.3 が求める「`DOが受理` / `Runnerが受理` / `モデル(Claude CLI)が受理`」の 3 段階 ACK を推測ではなく実測シグナルで区別できる。

5. **AWF と `pre-agent-steps` のバックグラウンドプロセス寿命（要実機確認項目）**
   - GitHub Actions は各ステップ終了時にバックグラウンドプロセスを回収しない場合もあるが、ジョブ終了時にクリーンアップされる（`ACTIONS_RUNNER_DEBUG` / プロセスグループ）。
   - ホスト Relay は `pre-agent-steps` で PID ファイル（`${RUNNER_TEMP}/relay.pid`）と readiness ファイル（`/tmp/gh-aw/relay/ready`）を書き出して起動し、`post-steps`（`if: always()`）で `SIGTERM` → 終了待機（フラッシュ完了保証）を行う設計とする。
   - **ローカル環境で未検証の項目（正直に明示）**: 実 GitHub-hosted Runner 上の Docker AWF コンテナ内で `--mount /tmp/gh-aw/relay:/tmp/gh-aw/relay:rw` の Unix ソケット UID/GID 権限と、実 Anthropic/Copilot API に対する `SIGINT` 中断後の同一セッション再指示の挙動は、実 GitHub Actions 環境での統合テストで確認する必要がある。

---

## 4. 上流 `github/gh-aw` への最小拡張提案（案 C）

組み込み `engine: claude` + `engine.durable` の全機能（Go 側 Bash allowlist 合成、モデルルーティング、リトライ、公式テレメトリ）を一切損なわずに双方向通信を実現する最小パッチ案:

1. `actions/setup/js/claude_harness.cjs` と `process_runner.cjs` に、オプトイン環境変数 `GH_AW_CLAUDE_IPC_SOCKET`（AWF 内マウントパス）のサポートを追加する。
2. 未設定時は現行と 100% 同一動作（後方互換）。
3. 設定時は:
   - CLI 引数へ `--input-format stream-json --include-partial-messages --replay-user-messages` を追加。
   - `runProcess` が `stdin` を閉じず、IPC ソケットから受け取った `{"type":"user_input",...}` を Claude stdin へ、`{"type":"interrupt"}` を `child.kill("SIGINT")` へ中継。
   - stdout の各 JSONL 行を既存ログ・`observeDurableSession` に流しつつ IPC ソケットへミラーリング。
4. `pkg/workflow/engine_durable.go` に `durable.concurrency-group`（例: `${{ inputs.conversation_id }}`）のオプトインを許容し、同一会話内の直列化を保ちながら別会話の並列実行を可能にする。
