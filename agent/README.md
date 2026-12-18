# GitHub-native Generative Agent

GitHub（`gh-aw` / Actions / MCP Gateway / Safe Outputs / Issue Artifacts）をエージェントの実行・権限・成果物基盤とし、Cloudflare Workers + SQLite-backed Durable Objects でリアルタイム双方向調停を行い、`ingenui` × `suraido.js` で単一 Deck を逐次描画するセルフホスト型パーソナルエージェントの実装です。

## ドキュメント・一次調査資料

- [`docs/research/upstream-findings.md`](./docs/research/upstream-findings.md) — Phase 0 一次資料調査、固定バージョン、API 検証結果、コスト・制約まとめ
- [`docs/research/gh-aw-bidirectional-poc.md`](./docs/research/gh-aw-bidirectional-poc.md) — `gh-aw` 標準ハーネス × Claude Code 双方向ストリーミング × Durable Engine のソースコード実読分析と上流拡張提案（Claude Code 時代の調査。現行は Pi）
- [`docs/research/pi-migration.md`](./docs/research/pi-migration.md) — Claude Code → Pi（`gh-aw` v1.4.8 × `@earendil-works/pi-coding-agent` 1.6.1 × Claude Sonnet 5.5）移行の互換性確認・検証結果・未検証事項
- [`docs/research/claude-federated-credentials.md`](./docs/research/claude-federated-credentials.md) — クイック修正の Claude を、鍵を置かずに Cloudflare の federated credential（Anthropic Workload Identity Federation）で呼ぶ設定と検証

## 構成

```text
.
├── .github/workflows/
│   ├── shared/pi-interactive.md      # BehaviorDefinedEngine (harness-script + MCP Gateway + gh-aw の Pi セットアップ)
│   ├── pi-slide-agent/               # Pi のガード拡張（読み取り専用境界・/v1beta 補正・メーター。workflows 権限のないトークンでは変更不可）
│   ├── agent.md                      # gh-aw 宣言的 Workflow 定義（voidzero-dev/setup-vp + vp pack）
│   └── agent.lock.yml                # gh aw compile --strict で生成（手修正しない）
├── docs/research/                    # Phase 0 調査・技術検証資料
├── src/
│   ├── protocol.ts                   # バージョン付き通信型・Valibot バリデーション
│   ├── slides/                       # ingenui コア → suraido.js 単一 LiveDeck アダプター・HTML エクスポート（プレビューと同じ suraido.js ビューアを 1 ファイルに同梱）・プロンプト構造比較
│   ├── session/                      # SQLite-backed Durable Object（WebSocket Hibernation・チャンク圧縮）
│   ├── worker/                       # Hono + oRPC (RPCHandler / Valibot) / jose JWT (Access・GitHub OIDC) / Workers AI 次回入力候補 / GitHub REST API
│   │   └── fast-path/                # ⚡ クイック修正: プロバイダー（Workers AI / Gemini）・プロンプト・検証付き適用・Deep path 同期
│   └── ui/                           # Solid 2.0 + @ui-sdk/solid + TanStack Solid Router/Query + @orpc/tanstack-query + Moonshine WASM + 隔離 iframe プレビュー
│       ├── agent-bridge.ts           # @ui-sdk/solid/agent createAgent + WebMCP registerTools（data-agent-confirm 承認ゲート）
│       └── pages/                    # / (新規会話), /conversations/$issueNumber (チャット×プレビュー), /compare (プロンプト/JSX比較)
├── tools/export-viewer-plugin.ts     # エクスポート用ビューアを単独ビルドし /export-viewer.json として出力する Vite プラグイン
├── tools/fast-path-eval.ts           # クイック修正モデルの比較スクリプト（実 API・手動実行専用、CI では動かない）
├── runner/                           # ホスト側 Trusted OIDC Relay・AWF 内 Pi Bridge（pi --mode rpc）・ローカル検証用 Pi シミュレータ
├── skills/slide-authoring/SKILL.md   # スライド制作スキル
├── tests/                            # 単体・SQLite統合・JWTセキュリティ・oRPC・実プロセスE2E・実Chrome UIテスト
├── cloudflare.config.ts              # Cloudflare cf CLI 型付き設定（staging / production モード分離 + Workers AI + enable_request_signal）
├── vite.config.ts                    # Vite+ 統合設定（@cloudflare/vite-plugin, @solidjs/vite-plugin, Vitest, Oxlint+tsrs, Oxfmt, tsdown）
└── package.json
```

## アーキテクチャの特徴

- **Agent-ready ヘッドレス UI（`@ui-sdk/solid` × `@ui-sdk/core`）**: フォーム・チェックボックス群・タブ・ツールバー・トグル・確認ダイアログ・ボタンを Vercel Labs UI SDK の Solid 2.0 コンポーネントで構成し、`agent-bridge.ts` の `createAgent()` + `registerTools()`（WebMCP）でエージェントが `snapshot()` / `act()` から直接操作可能。送信・停止・確定保存には `data-agent-confirm` を付与し、未承認操作を拒否します。
- **型安全 RPC + キャッシュ連携**: Hono 上の `/rpc/v2/*`（`RPC_PREFIX`。旧 `/rpc/*` は 410）に oRPC v2 の `RPCHandler` をマウント（Access JWT ミドルウェアはボディを読まず、応答は `c.newResponse(response.body, response)` で返却し `Body Already Used` を防止）。フロントエンドは **Solid 2.0 + TanStack Solid Router + TanStack Solid Query + `@orpc/tanstack-query`** でルートプリロード・URL Search Params バリデーション・キャッシュ無効化を一貫管理します。
- **エージェント本体（Pi、RPC モード）**: AWF サンドボックス内の Bridge が `pi --mode rpc`（`@earendil-works/pi-coding-agent` 1.6.1、モデル `anthropic/claude-sonnet-5-5`）を起動し、指示は `prompt`（`streamingBehavior: "followUp"`）、中断は `abort` として送り、`message_update` の `text_delta` だけをブラウザへ流します（thinking・ツール引数は流しません）。Pi の stdin を閉じると応答の途中でも破棄されるため、終了要求は応答が `agent_settled` になってから stdin を閉じます。Relay から届いたものを RPC コマンドとしてそのまま渡すことはなく、`/` で始まる指示は先頭に空白を付けて Pi の拡張コマンドとして実行されないようにします。
  - 読み取り専用の境界: `--tools read,grep,find,ls,codemode,tool_search,mcp__github__*,mcp__safeoutputs__*` に絞り（bash・edit・write は無効）、拡張・スキル・テンプレート・コンテキストファイルの探索を切り、`--no-approve` で起動します。さらに `.github/workflows/pi-slide-agent/slide-agent-guard.ts` が、codemode スクリプトからの入れ子呼び出しを含むすべてのツール呼び出しを許可リストで止め、RPC の `bash` コマンドも拒否します。MCP（GitHub・safe outputs）は `GH_AW_PI_CONFIG={"mcp":{"exposure":"codemode"}}` で codemode からだけ呼べます。
  - モデルの鍵: `ANTHROPIC_API_KEY` は AWF の api-proxy だけが持ち（gh-aw の `--exclude-env`）、Pi は `awf-proxy` というプレースホルダで api-proxy（`http://api-proxy:10001`）に話し、`/v1/messages` を呼びます。Bridge は Pi の子プロセスの環境からも `ANTHROPIC_API_KEY` などを外します。
  - Gemini に戻すとき: gh-aw v1.4.8 は Gemini でも Pi を api-proxy のルートに向けますが、Pi の Gemini クライアントは版を足さないため `/models/...` が 404 になります。ガード拡張は `session_start` で、モデルが Gemini で版が無いときだけ同じプロキシに `/v1beta` を補います（Claude では何もしません）。
- **セッションの保存と再開（gh-aw `engine.durable` は使わない）**: Pi のセッション（`GH_AW_PI_SESSION_DIR=/tmp/gh-aw/agent/pi-session` の `session.json` と、Pi のセッションディレクトリ `sessions/` の `<時刻>_<ID>.jsonl` 1 本）は、会話ごとの SQLite Durable Object に gzip アーカイブ（形式 `pi-session-v1`、ヘッダー `X-Session-Format`）として 1 MiB の BLOB 行で保存します（上限 8 MiB、展開後 64 MiB）。新規は Bridge が UUID を決めて `--session-id` で、再開はファイルを `--session <path>` で開き（ID 指定は作業ディレクトリが違うと黙って新規になるため）、`get_state` の ID が一致しなければ指示を送らずに Run を失敗させます。
  - 移行前のチェックポイント: Claude Code 時代のもの（形式なし）は Pi では再開できないため、DO は返さず（204）、Worker は次の Run に「セッションを復元できなかった」注記と現在のデッキを渡します。次に保存されたセッションで置き換わり、保存されなくても 90 日で消えます。
  - 保存: Pi が終了すると、AWF サンドボックス外のホスト Relay が `/tmp/gh-aw` を gh-aw の secret redaction が書き換える前に読み取ります（lstat、シンボリックリンク拒否、`O_NOFOLLOW`、通常ファイルのみ、パス許可リスト、認証情報の形をしたもの（Google API キー、Anthropic API キー、GitHub トークン、JWT、PEM 秘密鍵）。Relay には workflow の secret を渡しません）。それを OIDC 付きで `PUT /ws/runner/:issueNumber/session` し、Worker（本文を読まずに DO へ流すだけ）経由で DO がその Run の**保留中**世代として書き終えた後、`runner.complete` を送ります。Pi が指示を一度も受け取らなかった Run は保存しません（`sessionSaved: "none"`）。
  - 採用: 保留中の世代は、GitHub がその Run の成功（threat detection を含む）を報告したときにだけ現在のチェックポイントになり、旧世代はそのとき消えます。失敗・キャンセル・結論なしでは破棄して旧チェックポイントを残し、次の Run にはデッキを指示の先頭で渡します。`persistence.sessionSaved` は `none` / `pending` / `saved` / `failed` / `discarded` のいずれかです。
  - 保存できないとき: 認証情報を含む、不正なファイルがある、transcript が無い場合は旧チェックポイントを残します。上限（8 MiB、展開後 64 MiB）を超える場合だけ、毎回再発するのでチェックポイントを破棄し、次の Run は新しいセッションに現在のデッキを渡して始めます。
  - 再開: pre-agent ステップ（`session-restore-cli`）が Bridge より先に `GET` して展開します。チェックポイントがあるのに取得・展開できなければ Run を失敗させます（壊れたアーカイブなら破棄して、次の Run は新しいセッションで始まります）。
  - 保持: 最後の保存から 90 日で DO の alarm が削除します。採用されないまま残った保留中の世代（Run が終わった、または 90 日経った）も alarm が削除します。
  - 同時実行: 会話ごとの agent ジョブ concurrency（`gh-aw-agent-session-<issue>`）だけで、repo 全体のキューはありません。
- **リアルタイム双方向ストリーミング**: Durable Objects の **WebSocket Hibernation API** を維持し、ブラウザ (`/ws/browser/:issueNumber`) と GitHub Actions Runner (`/ws/runner/:issueNumber`) の双方向フレームを低コストで中継します。
- **指示は workflow_dispatch の入力に載せない**: Worker が送る dispatch 入力は `issue_number`・`target_repos`・`worker_ws_url`・`aw_context` だけです（入力は公開 Run ログの「Print prompt」や Artifact に残るため）。ユーザーの指示は Durable Object の `pending_inputs` 先頭に積まれ、Runner の `runner.hello` を受けて OIDC 認証済み Relay 経由の `do.input` として 1 度だけ届きます（3 段階 ACK は追指示と同じ）。Relay は Bridge 接続前に届いた入力を順に保持し、Bridge はワークフローのタスク文（`prompt.txt`）にこの最初の指示を続けたものを Pi の最初のターンにします。指示が既定 180 秒以内に届かなければ Pi を起動せず非ゼロ終了します。そのため Worker を通さず手動で起動した Run には指示がなく失敗し、gh-aw の threat-detection ジョブも指示本文を見ません。なお Pi の会話記録には指示が含まれますが、そのチェックポイントは公開 Artifact ではなく会話の Durable Object に保存します（下記「セッションの保存と再開」）。
- **Moonshine 日本語ストリーミング音声入力（ブラウザ WASM）**: `@moonshine-ai/moonshine-wasm`（`language: "ja"`, `max_tokens_per_second: "13.0"`）を動的ロードし、確定した発話を入力ドラフトへ追記します（自動送信は行いません）。`COOP: same-origin` / `COEP: require-corp` および `/preview.html` 側の `COEP/CORP` を設定済みです。
- **Workers AI 次回入力候補**: `cloudflare.config.ts` の `bindings.ai()` 経由で会話文脈から次回入力候補チップを提案します（`env.AI` 未接続環境では静的フォールバックに安全に降格し、クリックしてもドラフト入力のみで自動実行しません）。
- **⚡ クイック修正（Fast-path）**: 軽い修正は GitHub Actions を起動せず、Worker が直接モデル（既定は Workers AI、任意で Gemini）を呼んで数秒で返します。詳細は下の「[⚡ クイック修正](#-クイック修正fast-path)」を参照してください。
- **X の投稿（`<Post url>`）は文字の札として描く**: 部品一覧の `Post` は、X の投稿を本文・投稿者・日付の札にします。X の `widgets.js` は使いません（プレビューの iframe は `connect-src 'none'`、書き出した HTML は `default-src 'none'` のままです）。本文は Worker が X の公開 oEmbed（`https://publish.x.com/oembed`、鍵なし、`omit_script=1&dnt=true&hide_thread=1&hide_media=1`）から取り、返ってきた `<blockquote>` を workerd の `HTMLRewriter` で読んで文字だけにします（`blockquote > p` の本文と末尾のリンクの日付。HTML はページに入れません）。URL は `https://(x|twitter).com/<user>/status/<id>` だけを受け付け、1 デッキ 12 件まで、取れた札は isolate ごとに 1 時間覚えます。
  - プレビュー: iframe が描いたデッキの構文木から、実際に描く `<Post>` だけを拾って（`<Code>` や `<Stat>` の中のものは文字として描くので拾わない）`posts.wanted` で親の `SlidePreviewFrame`（会話画面と `/compare` の両方）に伝え、`SlidePreviewFrame` が oRPC の `posts.resolve` で札を受け取って `posts` で iframe に返します。レイアウト計測も札を受け取ってから測り直します。Worker への要求が失敗したときと、X が一時的に答えなかったとき（通信失敗・429・5xx。Worker は `retry` で返す）は、デッキがその投稿を含む間だけ、投稿ごとに 15 秒後にもう一度取りに行きます（新しく足した投稿は、ほかの投稿の待ち時間を待たずにすぐ取りに行きます）。削除・非公開の投稿は取りに行き直しません。届くまでと、削除・非公開などで取れない投稿は、`@ユーザー名` と「x.com で開く」リンクだけの札です。
  - 「x.com で開く」: プレビューの iframe は `allow-popups` を持たないので、iframe は `post.open` で `SlidePreviewFrame` に頼み、`SlidePreviewFrame` が URL を検査し直して `noopener` で開きます。リンクの色は本文色＋下線です（olivia のアクセント色は札の地に対して 4.5:1 に届かないため）。
  - 札の本文は 10 行で打ち切り、空行の連続は 1 行にまとめます（改行の多い投稿で投稿者の行がスライドからはみ出さないように）。oEmbed の応答はストリームで読み、64 KiB を超えた時点で読むのをやめます。
  - 書き出し（HTML ダウンロード・確定保存）: Worker が書き出しのときに同じ構文木から拾って読み、札をファイルの JSON に入れるので、開いても X へは通信しません。
- **プロンプト / スライド比較（`/compare`）**: 2 つのプロンプト案と JSX を左右の隔離 `SlidePreviewFrame` で同時描画し、`ingenui` パーサーでスライド枚数・見出し・JSX エラー差分を比較します。

## ⚡ クイック修正（Fast-path）

会話画面の「⚡ クイック修正」（継続実行の隣）は、見出しの言い換え・箇条書きの削減・はみ出しの解消のような軽い修正を、GitHub Actions Run を起動せずに Worker から直接モデルを呼んで反映します。待機中の「レイアウト修正を依頼」もこの経路を使います（Run の実行中は従来どおり Run の Pi へ送ります）。

### 流れ

1. `conversations.quickEdit({ issueNumber, prompt, messageId, viewContext?, scope?, provider? })`（oRPC）が、Run の起動と同じ `reserveDispatch` で会話を確保します。状態は `editing` になり、Actions Run とも別のクイック修正とも重なりません（Run 実行中・保存処理中は `run_already_active`）。
2. Worker がデッキの JSX を読み、モデルに渡すスライドを決めます。
   - **スライド単位（既定）**: 表示中のスライド（`viewContext.slideIndex`）だけ、レイアウト修正ではブラウザが計測した警告のあるスライド（最大 4 枚）だけを書き直させ、Worker 上で元のデッキへ差し戻します。デッキ全体の見出し一覧は文脈として渡します。1 枚を最大 4 枚に分割できます。
   - **デッキ全体**: 画面で「デッキ全体」を選んだとき（`scope: "deck"`）だけ、デッキ全体を書き直させます（Neurons を多く使い、全スライドが置き換わります）。スライド単位で `viewContext` が無いとき（`no_slide_in_view`）や、文字列中の `<Slide>` などでスライドの位置を一意に特定できないとき（`locate_failed`）は、勝手にデッキ全体へ広げずエラーを返します。
3. 返答は**まとめて検証してから一度に反映**します（逐次表示はしません）。ingenui パーサー + スライドスキーマで、返答のスライドにエラーが無いこと、差し戻したデッキを再パースして「触っていないスライドは元のまま・新しいスライドは返答どおり・エラーが増えていない」ことを確かめます。どれかを満たさなければ（不正な JSX・途中で切れた返答・枚数違い・45 秒のタイムアウト）エラーを返し、デッキも会話も元のままです。
4. DO の `commitQuickEdit` が、ユーザーの指示（チャット）・`jsx.reset` + `jsx.delta`（32K 文字ごと）・短い要約（アシスタントの `text.delta`）・元の状態へ戻す `run.status` を 1 回で書き、リビジョンを上げます。これらのイベントは `attempt: 0`（`QUICK_EDIT_ATTEMPT`、GitHub の attempt は 1 から）と新リビジョンを `runId` に持ち、`activeRun` は付けません。そのため reconcile のポーリングも GitHub へのキャンセルも起きません。処理中に「Run停止」でキャンセルされた・確保が期限切れになった修正は `dispatch_withdrawn` で拒否されます。

逐次表示ではなく一括反映にしたのは、プレビューの JSX ストリームが追記専用（`jsx.reset` で全消去してから追記）で、途中のスライドを書き換えるには結局デッキ全体を送り直す必要があり、しかも検証前の内容を出すと `jsx.reset` で元のデッキを消してしまい取り消せないからです。1 枚分の返答は数百トークンなので、待ち時間はモデルの応答時間とほぼ同じです。

### Deep path との同期

クイック修正後の状態には `deckEditedSinceCheckpoint: true` が付きます。次の「継続実行」では、Pi が再開するセッション（最後のチェックポイント）がその修正を知らないため、Run に渡す指示（workflow の入力ではなく、DO からリレー経由で最初の入力として届く指示）の先頭に「セッション外で編集された」旨の 1 行と現在のデッキ JSX を付けます。チャットに残るのはユーザーの指示だけです。この指示は 1 件 32K 文字（`MAX_INPUT_CHARS`）までなので、収まらない場合はデッキを省き、古いデッキを前提にしないよう伝える注記だけを付けます。フラグは、その後の Run が保存したチェックポイントが（Run の成功で）採用されたときに外れます。チェックポイントを保存しないまま終わった Run（保存失敗・中断・キャンセル）の後もフラグが立ち、チェックポイントが無い会話（未保存・破棄・期限切れ、および旧 Artifact 方式の会話）では「セッションを復元できなかった」旨の注記と現在のデッキを付けます。

### 設定

| 名前                                                   | 種類                                           | 既定                            | 内容                                                                                                                                            |
| ------------------------------------------------------ | ---------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI`                                                   | AI binding                                     | （設定済み）                    | Workers AI。未接続なら Workers AI のクイック修正は `workers_ai_unavailable`                                                                     |
| `FAST_PATH_MODEL`                                      | Variable                                       | `@cf/google/gemma-4-26b-a4b-it` | クイック修正に使う Workers AI モデル                                                                                                            |
| `GEMINI_API_KEY`                                       | **Secret**（任意、設定ファイルには宣言しない） | 未設定（Gemini 無効）           | オーナー自身の Gemini API キー。設定すると画面にモデル切替（Workers AI / Gemini）が出ます                                                       |
| `FAST_PATH_GEMINI_MODEL`                               | Variable                                       | `gemini-4-neon`                 | Gemini のモデル。Gemini 3 以降（thinking level 対応）を指定してください                                                                         |
| `CLAUDE`                                               | Federated credential binding（任意）           | 未宣言（Claude 無効）           | Anthropic の federated credential。下の `CLAUDE_*` があるときだけ宣言され、画面のモデル切替に Claude が出ます                                   |
| `CLAUDE_ORGANIZATION_ID` / `CLAUDE_FEDERATION_RULE_ID` | デプロイ時の環境変数（`.env.<mode>`）          | 未設定                          | Anthropic の組織 ID と federation rule（`fdrl_…`）。両方あると `CLAUDE` を宣言します。任意で `CLAUDE_WORKSPACE_ID`・`CLAUDE_SERVICE_ACCOUNT_ID` |
| `FAST_PATH_CLAUDE_MODEL`                               | Variable                                       | `claude-sonnet-5-5`             | Claude のモデル                                                                                                                                 |

```bash
vp exec cf workers secrets update GEMINI_API_KEY --mode production   # または Dashboard の Settings > Variables and Secrets
```

`GEMINI_API_KEY` を `cloudflare.config.ts` に `bindings.secret()` で宣言しないのは、そうすると `secrets.required` になり、キーを設定していない Worker の `cf deploy` が失敗するためです（Gemini を使わないオーナーのデプロイを壊さないため）。Worker の型（`WorkerEnv`）では任意の値として扱います。宣言していないので、ローカル開発の `.dev.vars` からは読み込まれません。

Gemini は公式 SDK `@google/genai` の **fetch のみを使う web ビルド**（`@google/genai/web`）を初回利用時に動的 import して呼びます（Node 専用の `google-auth-library` / `ws` / `protobufjs` は読み込みません。Worker バンドルでは別チャンク約 1 MB）。AI Gateway の BYOK は使わず、キーは Worker Secret だけに置きます。`gemini-4-neon` は有料枠専用（入力 $3 / 出力 $15 per 1M tokens）で既定の thinking が high のため、クイック修正では `thinkingLevel: "LOW"` を指定します。SDK の動作確認は Node 上で fetch をスタブしたテスト（ストリーミング・API キーのヘッダー・リクエスト本文）までで、workerd 上での実行と、その読み込みが Free プランの CPU 時間に与える影響は未検証です。

Claude は Cloudflare の federated credential binding（`provider: "anthropic"`、2026-12-16 からベータ）で呼びます。Worker の OIDC トークンを Cloudflare が Anthropic Workload Identity Federation で短期トークンに替え、Worker の外で付けるので、API キーは Worker にもダッシュボードにも置きません。公式 SDK `@anthropic-ai/sdk` を初回利用時に動的 import し、`fetch` を binding に渡します（`apiKey` はプレースホルダで、binding が取り除きます）。クイック修正では `claude-sonnet-5-5` を `effort: "low"` で呼び、安全分類器が断ったときは Anthropic が選ぶモデルで続ける server-side fallback（`fallbacks: "default"`）を有効にしています。Anthropic 側の設定（issuer・service account・federation rule）と注意点は [`docs/research/claude-federated-credentials.md`](./docs/research/claude-federated-credentials.md) にあります。

### モデル選定（Workers Free プラン）

既定の `@cf/google/gemma-4-26b-a4b-it` は、2026-07-28 の変更（Kimi K2.6 / K2.7 Code / GLM-5.2 などを Workers Paid 限定に）の後も Free プランで使えるモデルのうち、多言語（日本語）性能・256K コンテキスト・MoE（4B active）による速さ・単価（入力 9,091 / 出力 27,273 Neurons per 1M tokens）の釣り合いが最もよいものとして選びました。カタログ上は reasoning 対応モデルです。Gemma 4 の thinking はプロンプトで有効にしない限りオフのはずですが、Workers AI 上での実挙動は未確認です（出力トークン数は比較スクリプトの表で確認できます）。

- 目安（thinking がオフで、出力がスライドの JSX だけの場合）: スライド単位の修正 1 回は入力 約 1.5〜2K トークン（システムプロンプト約 4.5K 文字 + 対象スライド）・出力 約 0.3〜0.8K トークンで **約 25〜40 Neurons**。無料枠 10,000 Neurons/日で **1 日 約 250〜400 回**。デッキ全体（10 枚程度）は 1 回 約 100〜150 Neurons で **約 70〜100 回/日**。次回入力候補（`suggestions.next`）も同じ 10,000 Neurons を使います。
- Free の代替: `@cf/zai-org/glm-4.7-flash`（安価・多言語、reasoning 出力あり）、`@cf/qwen/qwen3-30b-a3b-fp8`（最安クラス）、`@cf/nvidia/nemotron-3-120b-a12b`・`@cf/openai/gpt-oss-120b`（大型・高価）。
- Paid（または AI Gateway クレジット）が必要な上位候補: `@cf/zai-org/glm-5.3-flash`（13,636 / 45,455 Neurons）、`@cf/deepseek-ai/deepseek-v4.1-flash-1017`、`@cf/moonshotai/kimi-k2.6`、`@cf/zai-org/glm-5.2`。

出典: [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)、[2026-07-28 changelog](https://developers.cloudflare.com/changelog/post/2026-07-28-models-require-workers-paid/)、[gemma-4-26b-a4b-it](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)。

### モデル比較スクリプト（手動実行・CI 対象外）

`tools/fast-path-eval.ts` は、実際の Workers AI（と任意で Gemini）に日本語の修正指示 6 件（箇条書き削減・見出し短縮・はみ出し修正・分割・表追加・デッキ全体への追加）をフィクスチャのデッキで投げ、Worker と同じプロンプト・検証で、レイテンシ（全体と最初のトークンまで）・有効率・トークン数・推定 Neurons・1 日あたりの回数・全出力を比べます。実 API を呼び Neurons を消費するので CI では動きません（認証情報が無いとスキップ）。

```bash
# Workers AI の Read/Edit 権限を持つ API トークン
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... vp run eval:fast-path
# 候補・繰り返し回数・Gemini を指定
FAST_PATH_EVAL_MODELS="@cf/google/gemma-4-26b-a4b-it,@cf/zai-org/glm-4.7-flash" FAST_PATH_EVAL_RUNS=3 \
  GEMINI_API_KEY=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... vp run eval:fast-path
```

結果は `agent/.fast-path-eval/report-<時刻>.md`（要約表 + 全出力）と `.json` に出力されます（git 管理外）。

### 制約・未検証事項

- 実モデル（Workers AI / Gemini）への呼び出しは、このリポジトリのテストではすべてモックです。各モデルの実際の日本語品質・レイテンシ・ストリーム形式、`max_tokens`（スライド単位 4,096 / デッキ全体 16,384）がそのまま受け付けられるかは、上のスクリプトで確認してください。
- デッキ付きの指示が DO から Run の最初の入力として届くことは DO のテストで確認していますが、リレーとブリッジを通した実 Run では未確認です。
- 「レイアウト修正を依頼」のクイック修正経路は、実ブラウザのテストがありません（ボタンの判定は `canQuickEdit` と同じです）。
- Worker がクイック修正の途中で止まった場合（CPU 上限超過など）、会話は確保の期限（60 秒）まで `editing` のままで、期限後の最初の読み込み（ページ再読込・次の操作）で元の状態に戻ります。GitHub を問い合わせないよう、`editing` は reconcile のポーリング対象にしていません。
- Workers Free の CPU 時間上限（10 ms / リクエスト）に対し、クイック修正の検証（パース数回）は 30 枚・7.5K 文字のデッキで手元計測 3〜6 ms です。非常に大きなデッキでは上限に近づく可能性があります。

## 開発・検証コマンド（Vite+ `vp` & Cloudflare `cf` CLI）

`npm` / `tsc` / `wrangler` は使用せず、**Vite+ (`vp` / `tsrs` / `tsdown`)** と **Cloudflare `cf` CLI (`cf@1.0.0-rc.6`)** に統一しています。

```bash
vp install                            # 依存関係インストール（裏側は pnpm@12.21.0 に委譲 + pre-commit hook 自動有効化）
vp check                              # Oxfmt + Oxlint + tsrs 型チェック（一括検証）
vp check --fix                        # 自動フォーマット + Lint 自動修正 + tsrs 型チェック
vp run typecheck                      # tsrs 型チェックのみ（vp check --no-fmt --no-lint）
vp test run                           # Vitest（単体・SQLite DO・JWT認証・実プロセスE2E・実Chrome UI）
vp run mutate                         # @mizchi/mutator ミューテーションテスト（コア・認証・秘匿マスク）
vp run mutate:diff                    # origin/main との差分ミューテーションテスト
vp run eval:fast-path                 # クイック修正モデル比較（実 API・要 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN）
vp run build                          # cf build --mode production（Worker + クライアント）+ vp pack（Runner CLI）
vp run build:staging                  # cf build --mode staging + vp pack
vp run dev                            # cf dev（Vite+ + Workers ランタイム統合開発サーバー）
vp run dev:staging                    # cf dev --mode staging
vp run aw:compile                     # gh aw compile .github/workflows/agent.md --strict
```

### 自動 Lint / Format / 型チェック

- **ローカルコミット時（Vite+ Commit Hooks）**: `.vite-hooks/pre-commit` が `vp staged` を実行し、`vite.config.ts` の `staged: { "*": "vp check --fix" }` によりステージ済みファイルへ Oxfmt・Oxlint 自動修正と `tsrs` 型チェックを自動適用します（`vp install` 時の `prepare` で自動有効化）。
- **Push / PR 時（GitHub Actions CI）**: `.github/workflows/lint.yml` が `voidzero-dev/setup-vp` 経由で `vp check`・`vp run knip`・Staging/Production `cf deploy --dry-run`・`vp test run` を自動実行します。

## デプロイ（agent-deploy）

本番への道は `tools/agent-deploy.mjs` の一本だけです。Claude Code では `agent-deploy` スキル（`.claude/skills/agent-deploy/`）がこれを使って、事前チェック → マージ → デプロイ → 疎通確認を順に進めます。

```bash
node tools/agent-deploy.mjs check                     # 読むだけ（ビルドと dry-run はする）。--mode staging も可
node tools/agent-deploy.mjs deploy --mode production --confirm gh-aw-generative-agent
```

守る約束は一つ、**Worker はワークフローの参照先（production は `origin/main`、staging は `origin/staging`）と同じコミットから作る**ことです。Worker はワークフローをそのブランチから起動するので、ずれると新旧が噛み合いません。そのため `deploy` は、HEAD がそのブランチの先頭と一致するときしか動きません（マージしてからデプロイ）。

`check` が確かめる項目:

- 作業ツリーがきれい
- lock が `agent.md` と一致する（`gh aw compile --strict` で作り直して差分を見る）
- Worker の必須変数が埋まっていて、`origin` と GitHub のリポジトリ ID に一致する
- `vp check`・knip・agent のテスト・そのモードのビルド・デプロイの dry-run
- 実行中の Run がない
- Actions の secret `ANTHROPIC_API_KEY` と、Worker の secret `GITHUB_TOKEN` がある

Cloudflare Access のポリシーなど、確かめられないものは最後に「人が確かめること」として毎回表示します。

`deploy` は check を全部やり直し、✗ か「マージ待ち」が一つでもあれば何も上げません。通れば check でビルドしたもの（`--prebuilt`）を、コミットのタグ付きで上げ、`/api/health` を叩きます。check はビルド後に `worker.config.json` を読み、焼き込まれた変数が渡した値と同じことも確かめます。`/api/health` の URL は `agent/.env.<mode>` の `AGENT_URL`、無ければ `cf deploy` の出力から取ります（workers.dev の URL はアカウントのサブドメインを含むため、Worker 名からは作れません）。

**初回デプロイ**: `GITHUB_TOKEN` は `bindings.secret()` で宣言しているため、secret の無い Worker への `cf deploy` は失敗します。そして初回はまだ設定先の Worker がありません。そこで初回だけ、リポジトリの外のファイル（例: `~/.config/gh-aw-agent/secrets.production.env` に `GITHUB_TOKEN=…`）を `deploy --secrets-file <path>` で一緒に上げます。スクリプトはファイルの有無と git に入らないことだけを確かめ、中身は読みません。上げたあとで `check` をもう一度流し、`GITHUB_TOKEN` が ✓ になることを確かめてください。2 回目からはファイルは要りません。`GEMINI_API_KEY` は宣言していないのでこのファイルでは上がらず、あとから設定します。この手順は実アカウントではまだ試していません。

**Actions 変数 `OIDC_AUDIENCE`**: `infra/`（Alchemy v2）が `agent/targets.ts` と同じ値で入れます（`infra/README.md`）。relay とセッション復元は、この値で OIDC トークンを取ります。Worker は自分の `OIDC_AUDIENCE` と違うトークンを拒みます。`check` がビルドの値と比べるので、`infra/` を反映していない間は、同じ値を Settings → Secrets and variables → Actions → Variables に手で登録してください。リポジトリに一つしか置けないため、staging と production の両方には合わせられません。

### Worker の変数（重要）

`cloudflare.config.ts` は変数を**デプロイしたマシンの環境変数**から読みます。空のまま `cf deploy` すると、ダッシュボードで入れた値も空で上書きされます（Cloudflare は設定ファイルを正とするため）。値は `agent/.env.production`（staging は `agent/.env.staging`。`.env.*` は git 管理外）か環境変数で渡してください。

- 必須の変数: `GITHUB_CENTRAL_REPO_ID`, `GITHUB_CENTRAL_OWNER`, `GITHUB_CENTRAL_REPO`, `ALLOWED_TARGET_REPOS`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`
- 任意の変数: `FAST_PATH_MODEL` / `FAST_PATH_GEMINI_MODEL` / `FAST_PATH_CLAUDE_MODEL`、Claude を使うときの `CLAUDE_ORGANIZATION_ID` / `CLAUDE_FEDERATION_RULE_ID`（任意で `CLAUDE_WORKSPACE_ID` / `CLAUDE_SERVICE_ACCOUNT_ID`）、および `GITHUB_WORKFLOW_REF` と `OIDC_AUDIENCE`（既定値あり）
- GitHub Actions secret（人が設定する）: `ANTHROPIC_API_KEY` だけ。本体の Pi（Claude Sonnet 5.5、AWF の api-proxy 経由）も、safe outputs の前の脅威検出（`detection-engine: claude`）もこのキーで動きます。`COPILOT_GITHUB_TOKEN` や `GH_AW_*` は gh-aw の任意の代替で、要りません
  - 鍵を受け取るジョブ: agent（api-proxy 用。サンドボックスには入りません）、detection、activation（gh-aw の「鍵が空でないか」の確認だけ。Claude Code 時代と同じで、lock を後加工しないと外せません）
- Secret（ダッシュボードか `vp exec cf workers secrets update <名前> --worker <worker>` で、人が設定する）:
  - `GITHUB_TOKEN`
  - 任意で `GEMINI_API_KEY`。クイック修正の Gemini 用で、`cloudflare.config.ts` には宣言しません。

| 項目               | Staging                                              | Production                                   |
| ------------------ | ---------------------------------------------------- | -------------------------------------------- |
| Worker 名          | `gh-aw-generative-agent-staging`                     | `gh-aw-generative-agent`                     |
| ワークフローの参照 | `staging` ブランチ                                   | `main` ブランチ                              |
| Durable Object     | Worker ごとに別の SQLite DO                          | Worker ごとに別の SQLite DO                  |
| `OIDC_AUDIENCE`    | `https://gh-aw-generative-agent-staging.workers.dev` | `https://gh-aw-generative-agent.workers.dev` |

GitHub の手動起動（workflow_dispatch）は、ワークフローが既定ブランチ（`main`）にあるときしか呼べません。staging を使う場合も、先に `main` にワークフローが入っている必要があります。

### Workers Builds（任意）

Cloudflare 公式 GitHub App（Workers Builds）を `main` / `staging` につなぐと、マージ時に Worker も自動でデプロイされます。その場合は、**ビルド設定の環境変数**に上の必須変数を入れてください。入れないと、空の値でデプロイされます（ランタイムの Variables 画面ではなく、ビルド側の設定です）。

Build command は `pnpm exec vp check && pnpm exec vp test run`、Deploy command は `pnpm exec cf deploy --mode <production|staging>` です。自動デプロイを使う場合も、マージ後に `node tools/agent-deploy.mjs deploy` を流してください。チェック済みの変数で同じコミットを上げ直し、疎通を確かめるためです。

### Claude Code の柵（フック）

`.claude/settings.json` は、Bash とファイル編集の前に `tools/claude-guard.mjs` を走らせます。これはコマンド文字列で判定する事故防止の柵で、セキュリティ境界ではありません。

- **止めるもの:**
  - スクリプトを通さない `cf deploy` / `wrangler deploy` / `deploy:*` スクリプト
  - secret の書き換え
  - `main` / `staging` への push
  - `--no-verify`
  - lock ファイルの手書き
  - コマンドラインに書かれたトークン
- **人に聞くもの:**
  - `agent-deploy.mjs deploy`
  - PR のマージ
  - ワークフローの手動起動・再実行
  - ロールバック

判定ロジックのテストは `vp run test:tools` で走らせます（CI でも実行します）。

## 実機デプロイ前に確認が必要な事項

- ワークフローは `gh-aw` `v1.4.8` の `gh aw compile --strict` でコンパイルしています（共有エンジン定義 `shared/pi-interactive.md` の `behaviors.harness-script`。`engine.durable` は使いません）。`agent-deploy check` はインストール済みの `gh aw` が lock の版（v1.4.8）と同じときだけ lock を比べます。Worker と `agent.lock.yml` は同じコミットからデプロイしてください（新しいワークフローは Worker の `/ws/runner/:issueNumber/session` を、新しい Worker は新しい Relay の保存を前提にします）。手順は上の「デプロイ（agent-deploy）」のとおりです。
- X の oEmbed はサンドボックスから実際には呼んでいません（応答形式は X の公開ドキュメントと 2026-12 時点の実例に合わせ、テストは偽の応答で確認）。デプロイ後に実在の投稿 URL で札が出ることを確かめてください。`HTMLRewriter` の読み取りは Miniflare（workerd 1.20261208.1）で確認済みです。
- 実 GitHub-hosted Runner 上での Docker AWF マウント（`/tmp/gh-aw/relay:/tmp/gh-aw/relay:rw`）の UID/GID 権限、実 Claude Sonnet 5.5（AWF api-proxy 経由）への `abort` 後の同一セッション再指示は、実 GitHub Actions 環境での統合テストで確認してください（ローカルでは偽の Anthropic API・偽の Gemini と実 Pi 1.6.1 で確認済み。詳細は [`docs/research/pi-migration.md`](./docs/research/pi-migration.md)）。
