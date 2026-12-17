# Claude Code → Pi 移行（Generative Slide Agent）

- 調査・実装日: 2026-12-17
- 基準: `github/gh-aw` **v1.4.8**（2026-12-05 公開、linux-arm64 バイナリの SHA-256 を `checksums.txt` と照合）、`@earendil-works/pi-coding-agent` **1.6.1**（2026-11-25 公開、`sha512-+VSb95N4…lVAQ==`）、モデル `anthropic/claude-sonnet-5-5`
- 経緯: 最初は `google/gemini-4-neon`（`secret-strategy: gemini-api-key`）で実装したが、Gemini 固有の回避策（`/v1beta` の補正、脅威検出の Copilot BYOK、鍵の差し替え）が増えたため、モデルを Claude に替えた（いまは Claude Sonnet 5.5）。鍵・脅威検出・activation の扱いは Claude Code 時代と同じに戻り、Pi への移行で変わるのは CLI とブリッジとセッション形式だけになった。Gemini で分かったことは §3・§4 に残す
- 参照した過去事例: `kotarotaniguchi0523/mac-host-setup` #86（Pi Freehand 移行）・#91（`/v1beta` 404 修正）、`kotarotaniguchi0523/memo` #3（Pi の Issue ワークフロー、未マージ）

## 1. 何を置き換えたか

| 部品           | Claude Code 時代                                                                | Pi                                                                                |
| -------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| エンジン定義   | `shared/claude-interactive.md`（`universal-llm-consumer`、`ANTHROPIC_API_KEY`） | `shared/pi-interactive.md`（`universal-llm-consumer`、`ANTHROPIC_API_KEY`）       |
| CLI            | `claude --print --input-format stream-json …`                                   | `pi --mode rpc`（JSONL のコマンド・応答・イベント）                               |
| 起動前の準備   | なし                                                                            | gh-aw 自身の `pi_models_json.cjs`・`pi_runtime.cjs`（組み込み Pi エンジンと同じ） |
| 追指示         | stdin へ `{"type":"user",…}`                                                    | `{"type":"prompt","streamingBehavior":"followUp"}`                                |
| モデル受理 ACK | `--replay-user-messages` のエコー                                               | ユーザーメッセージの `message_start`                                              |
| 中断           | プロセスグループへ SIGINT                                                       | RPC の `abort`                                                                    |
| 終了           | stdin を閉じる                                                                  | 応答が `agent_settled` になってから stdin を閉じる                                |
| セッション     | `CLAUDE_CONFIG_DIR` の `projects/`・`tasks/`・`todos/`                          | `sessions/<時刻>_<ID>.jsonl` 1 本（アーカイブ形式 `pi-session-v1`）               |
| 脅威検出       | `detection-engine: claude`                                                      | `detection-engine: claude`（変更なし）                                            |

Relay（ホスト側、OIDC を持つ）、DO、Worker、ブラウザとのプロトコルは変えていません。Worker と DO が知る差は、チェックポイントの形式ヘッダー `X-Session-Format: pi-session-v1` だけです。

## 2. 過去事例の教訓と、この実装での扱い

| 教訓（出典）                                                                                                                                                             | この実装                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gh-aw v1.4.8 は Pi の Gemini モデルを AWF proxy のルート（`http://api-proxy:10003`）に向け、Pi の `google-generative-ai` クライアントは版を足さないので初回が 404（#91） | ガード拡張の `session_start` で、`api` が `google-generative-ai` かつ base URL に版が無いときだけ、同じプロキシに `/v1beta` を足して `registerProvider` する。`/v1beta`・`/v1`・`/v1alpha` で終わる URL には足さない（二重付加なし）。Claude では Pi が `/v1/messages` を自分で足すので何もしない（実 Pi で確認） |
| 拡張は、エージェントのトークンが書けない場所に置く（#86）                                                                                                                | `.github/workflows/pi-slide-agent/`（`workflows` 権限のない App/Actions トークンは変更できない）。Pi の型以外は import しない                                                                                                                                                                                     |
| メーターは codemode 内の呼び出し（`parentToolCallId` あり）には付けず、`content` を置き換えるときは `structuredContent` を返す（#86）                                    | 同じ。単体テストで確認                                                                                                                                                                                                                                                                                            |
| `GH_AW_PI_CONFIG` で `mcp.exposure=codemode`、`builtin:mcp`・`builtin:codemode`・`builtin:tool-search`（#86）                                                            | 同じ。gh-aw の `pi_runtime.cjs` が `GH_AW_PI_CONFIG` を読んで Pi の `mcp.json` を書く                                                                                                                                                                                                                             |
| activation ジョブにも鍵の確認ステップが入る（#86。向こうは `compile.py` で後加工して外した）                                                                             | ここでは後加工しない（`agent-deploy check` が「lock = コンパイル結果」を確かめるため）。activation は Claude Code 時代と同じ形で `ANTHROPIC_API_KEY` を受けるので、境界は変わらない。§5 参照                                                                                                                      |
| 依存は版を固定し、ライフサイクルスクリプトを走らせない（memo #3 の `--ignore-scripts`）                                                                                  | ワークフローは gh-aw の `npm install -g @earendil-works/pi-coding-agent@1.6.1`（`NPM_CONFIG_IGNORE_SCRIPTS=true`、`NPM_CONFIG_MIN_RELEASE_AGE=3`）。開発用は `agent` の devDependency に 1.6.1 を完全一致で追加（pnpm の `allowBuilds` に無いので build スクリプトは走らない）                                    |
| 第三者の Pi 拡張・パッケージを使わない（#86）                                                                                                                            | 読み込むのは自前のガード拡張、Pi 同梱の `builtin:*`、gh-aw のセットアップアクションの `pi_provider.cjs`（固定版 v1.4.8）だけ。`--no-extensions`・`--no-skills`・`--no-prompt-templates`・`--no-themes`・`--no-context-files`・`--no-approve`                                                                      |

## 3. 互換性確認で分かったこと（実測）

1. **RPC の終了**: stdin の EOF で Pi はイベント購読を外して runtime を破棄する（`modes/rpc/rpc-mode.js` の `shutdown`）。Claude と同じように「閉じれば応答を書き終えて終わる」と思って stdin を閉じると、応答が途中で切れる。Bridge は終了要求を受けても、応答が `agent_settled` になるまで stdin を閉じない。
2. **セッションの再開**: `--session-id <id>` は作業ディレクトリが同じセッションしか探さず、見つからないと**黙って同じ ID で新規作成**する。別ランナーで復元したセッションはファイルを `--session <path>` で開き、`get_state` の `sessionId` が会話のものと違えば指示を送らずに失敗させる。
3. **JSONL の区切り**: Node の `readline` は U+2028/U+2029 でも行を切る。`JSON.stringify` はこれらをエスケープしないので、応答にこの文字があると記録が壊れて捨てられていた（Claude 時代の Relay↔Bridge の IPC にもあった潜在不具合）。`runner/jsonl.ts` で LF だけで区切る。
4. **スラッシュコマンド**: Pi は `/` で始まるプロンプトを拡張コマンド（`builtin:mcp` の `/mcp login` など）として、どの拡張の `input` フックより先に実行する。Bridge は先頭に空白を 1 つ付けて送る（モデルが読む語は同じ）。
5. **codemode から届くツール**: `--tools` に無いツールは codemode の `tools` にも無い（`tools.bash does not exist`）。ガード拡張は `before_agent_start` で許可外を外し、`tool_call` で入れ子の呼び出しも止める（`--tools` が誤って bash を通しても止まることを実 Pi で確認）。
6. **max-turns**: カスタムエンジンは `capabilities.max-turns` を宣言しないとコンパイルが通らない。Claude 時代は宣言だけで CLI に渡していなかった。今回はガード拡張が `GH_AW_MAX_TURNS`（=40）を 1 応答あたりの上限として強制し、超えたら `abort`、Bridge は `pi_reply_aborted` としてブラウザに伝える。
7. **鍵の受け渡し**（Gemini 版で確認）: `engine.env` に `GEMINI_API_KEY: ${{ secrets.… }}` を書くと strict コンパイルは黙って落とす（api-proxy に鍵が届かない）。Claude 版は Claude Code 時代と同じ `universal-llm-consumer` で、gh-aw が `ANTHROPIC_API_KEY` を api-proxy に渡し、`ANTHROPIC_BASE_URL=http://api-proxy:10001` を設定する。Pi の設定値（`GH_AW_PI_GATEWAY_*`、`GH_AW_LLM_PROVIDER=anthropic`）は、gh-aw v1.4.8 の組み込み Pi エンジンを `anthropic/claude-sonnet-5` でコンパイルして得たものと同じにした。
8. **コンパイル時の警告**: 「`pi-interactive@1.6.1` の公開日を公開メタデータで確かめられない」（cooldown）。npm で 2026-11-25 公開（22 日経過）を確認した。safe update mode は、直前の lock（Gemini 版）との比較で `ANTHROPIC_API_KEY` を「新しい制限付き secret」と出すが、main の lock（Claude Code 版）から見れば同じ secret のまま。

## 4. 検証結果

- `vp check`（Oxfmt・Oxlint・tsrs）: エラー 0（警告は既存のもの）。ガード拡張は `agent/tsconfig.json` の `paths` で Pi の型を解決し、hoisted / isolated のどちらの `node_modules` でも型検査が通る。
- `knip`: 指摘なし。`node --test tools/*.test.mjs`: 22 件成功。
- `vp test run`（agent）: 414 件成功、6 件スキップ（実 Chrome が無い 2 ファイル）。
  - `pi-real-rpc.test.ts`（実 Pi 1.6.1 + 偽 Anthropic API / 偽 Gemini、8 件）: Claude Sonnet 5.5 は gh-aw 形の `models.json`（プロキシのルート、Pi のカタログから写した設定）から `/v1/messages` に届き、Sonnet 5.5 が受け付ける形（adaptive thinking、`temperature` なし）で送られ、鍵はプレースホルダ `awf-proxy` だけ、テストの環境に置いた本物の鍵の値は送られない／Gemini では `/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse` に届き、鍵はプレースホルダだけ／`/v1beta` 付きの URL に二重に足さない／codemode から bash・write に届かず read は使える、メーターは最上位の結果だけ／`--tools` が bash・write を通してもスクリプトから実行できない／`/mcp login` がコマンドにならずモデルに届く／チェックポイントの往復後に別ランナーで同じセッションを再開／`abort` 後も同じセッションで追指示できる。
  - `pi-bridge-negative.test.ts`（7 件）: Relay から届いた `bash`・`switch_session`・生の `prompt` などは Pi に渡らない（Pi が受けたのは `get_state` と `prompt` だけ）／Pi の環境に `ANTHROPIC_API_KEY`・`GEMINI_API_KEY`・OIDC・`GITHUB_TOKEN` が無い／別セッションが開いたら指示を送らず失敗／Pi の異常終了／頼んでいない中断の通知／U+2028。
  - `pi-guard-extension.test.ts`（7 件）、`session-checkpoint-runner.test.ts`（Pi 形式・旧 Claude アーカイブ・Google API キー拒否などを含む 76 件）、DO/Worker（形式ヘッダー必須、旧チェックポイントは返さずデッキを渡す）、E2E（モック Pi、14 件）。
- **BehaviorDefinedEngine 経由のモック実行**（/tmp、リポジトリ外）: コンパイル済み lock から harness と MCP 変換スクリプトを取り出し、gh-aw v1.4.8 の `actions/setup/js`、実 Pi 1.6.1、偽の api-proxy、偽 Relay で実行した。
  - Claude Sonnet 5.5 の lock（`api-proxy:10001` に偽 Anthropic API）: `pi_models_json.cjs` は `baseUrl: http://api-proxy:10001`（`anthropic-messages`、Pi 1.6.1 のカタログにある Sonnet 5.5 の `reasoning`・`thinkingLevelMap`・`compat`）を書き、リクエストは `POST /v1/messages?beta=true`（`model: claude-sonnet-5-5`、`thinking: {type: "adaptive", block_binding: {prefix_mismatch_behavior: "drop_block"}}`、`output_config.effort: low` と応答ごとの effort 指定、`temperature` なし、`x-api-key: awf-proxy`、`x-awf-caller: main`）、Bridge はテキストと JSX を流して終了コード 0。
  - Gemini の lock（`api-proxy:10003` に偽 Gemini）: `pi_models_json.cjs` は `baseUrl: http://api-proxy:10003` を書き、リクエストは `/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`（鍵 `awf-proxy`、`x-awf-caller: main`）、`mcp.json` は github・safeoutputs とも `exposure: codemode`、Bridge はテキストと JSX を流して終了コード 0。ガード拡張から `/v1beta` 補正だけを外すと、同じ harness で `/models/gemini-4-neon:streamGenerateContent` → 404（CI で起きたものと同じ）になり、ブラウザには `pi_turn_error` が届いた。

### クロスレビュー（GPT-6.3 Astra）で直したこと

- 指示は 1 件ずつ送り、Pi が前の指示を始めてから次を送る。2 件が同時に届くと Pi の事前処理を両方が通り、2 件目が黙って捨てられていた（実 Pi で再現）。中断で Pi のキューに残った指示に、後の指示が追い越されることもなくなる。
- 中断（ブラウザからでもターン上限でも）で Pi は待機中の follow-up を実行せずに止まる。止まった後に `clear_queue` でキューを取り戻し、未開始の指示を元の順に送り直す。
- Pi の起動中に届いた中断は、指示を捨てずに `stopped: false` と返す。捨てるとタスク文や、Worker がクイック修正後に添えたデッキが失われるため。
- ツール呼び出しの後の新しいメッセージが ` ```ui+jsx ` で始まるとき、前のテキストと同じ行にならないよう改行を入れる。
- JSX を書かなかった Run は `finalJsx` を送らない。空文字で保存済みのデッキを上書きしていた（Claude Code 時代からの不具合）。
- ターン上限は 1 応答ごとに数える。ユーザーメッセージで数え直し、上限でツール結果・エラー・`length` の後に続くときだけ止める。

指摘のうち 2 件は直していない。

- ストリームのチャンク境界をまたぐ秘密情報は、マスクで検出できない。チャンクごとにマスクする Relay の既存の設計の限界で、GitHub トークンなど既存のパターンにも同じく当てはまる。別途の課題とする。
- モデル呼び出しが最終的に失敗した Run を、終了コード 0 にしている。エラーはブラウザに届き、保存されるセッションの内容も正しい。Run を失敗扱いにするとデッキとチェックポイントが捨てられるので、成功扱いのままにした。

## 5. 権限と信頼境界（lock の実測）

| ジョブ                    | `ANTHROPIC_API_KEY`                                                               | `id-token: write`               | 備考                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| activation                | 空でないかの確認ステップだけ                                                      | あり（変更前から）              | Claude Code 時代と同じ                                                                               |
| agent                     | api-proxy 用。AWF の `--exclude-env ANTHROPIC_API_KEY` でサンドボックスに入らない | あり                            | OIDC はホストの Relay・復元ステップだけが使い、`ACTIONS_ID_TOKEN_REQUEST_*` もサンドボックスから除外 |
| detection                 | `detection-engine: claude`                                                        | なし                            | Claude Code 時代と同じ                                                                               |
| safe_outputs / conclusion | なし                                                                              | conclusion はあり（変更前から） |                                                                                                      |

Pi の子プロセスには Bridge がさらに `ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`・`GEMINI_API_KEY`・`GOOGLE_API_KEY`・`GITHUB_TOKEN`・`ACTIONS_ID_TOKEN_*` を渡さない。保存するセッションは Anthropic・Google の API キーの形も検査する。

## 6. 未検証・残るリスク

- 実 GitHub Actions 上の実行（AWF api-proxy の `/reflect` が返す base URL、実 Claude Sonnet 5.5、実 MCP Gateway と codemode、Unix ソケットのマウント権限）は未実行。ローカルの偽 Anthropic API・偽 api-proxy での確認だけ。
- 実 Chrome の UI テスト 2 ファイル（ボタン名「中断」への変更を含む）はローカルに Chrome が無く未実行。CI で走る。
- activation ジョブが鍵の確認のために `ANTHROPIC_API_KEY` を受ける点は Claude Code 時代のまま（後加工しない限り gh-aw の仕様）。
- codemode の `models`（分類・画像生成）は Pi のセッションの資格情報（= AWF api-proxy）で呼べる。境界外への書き込みではないが、費用は Anthropic 側の上限と AWF の `maxRuns` に依存する。
- `pi_provider.cjs` は AWF の `/reflect` に接続して情報を記録するだけで、失敗しても Run は続く（ローカルでは接続失敗を確認）。
- 移行前の Claude Code チェックポイントは返さないだけで、次の保存か 90 日で消える。

## 7. 今回は入れなかったもの: `@earendil-works/chord`

chord（1.10.0、MIT、pi モノレポ）は、プロセス間のオブジェクト参照・差分購読（`WatchHandle`）・`ipcLink`/`webSocketLink`・ack 窓（K=2）・`withCancel`/`withAbortSignal` によるリンク越しのキャンセルを持つ。ただし Node の fork 前提で、Durable Object 上での動作は将来の目標、直近 3 版が破壊的変更を含み、Pi 1.6.1 も依存していない。既存の DO・WebSocket Hibernation・oRPC・Pi RPC と役割が重なり、OIDC を持つ Relay（最も信頼が要る部品）の依存を増やすことになるため、今回は追加しない。

具体的に解消しうる問題（採用を検討するなら）:

- Relay↔Bridge の Unix ソケット IPC には、WebSocket 側（未 ACK キュー 200 件・再送）にある ack・バックプレッシャー・再接続が無い。`ipcLink` + ack 窓で置き換えれば、Bridge が詰まったときの取りこぼしを型付きで扱える。
- 中断が DO（`do.interrupt`）→ Relay → Bridge（`interrupt`）→ Pi（`abort`）と 3 つの手書きの対応でつながっている。リンク越しの `AbortSignal` で 1 本にでき、タイムアウト時の扱い（今は 5 秒で `stopped: false`）も揃う。
- ブラウザのデッキ状態は `jsx.reset` + `jsx.delta` の追記専用で、途中のスライドだけを差し替えられない（クイック修正は一括置換で回避）。差分購読の ops なら部分更新を表せる。
