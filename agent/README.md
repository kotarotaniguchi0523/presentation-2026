# GitHub-native Generative Agent

GitHub（`gh-aw` / Actions / MCP Gateway / Safe Outputs / Issue Artifacts / Durable Engine）をエージェントの実行・記憶・権限・成果物基盤とし、Cloudflare Workers + SQLite-backed Durable Objects でリアルタイム双方向調停を行い、`ingenui` × `suraido.js` で単一 Deck を逐次描画するセルフホスト型パーソナルエージェントの実装です。

## ドキュメント・一次調査資料

- [`docs/research/upstream-findings.md`](./docs/research/upstream-findings.md) — Phase 0 一次資料調査、固定バージョン、API 検証結果、コスト・制約まとめ
- [`docs/research/gh-aw-bidirectional-poc.md`](./docs/research/gh-aw-bidirectional-poc.md) — `gh-aw` 標準ハーネス × Claude Code 双方向ストリーミング × Durable Engine のソースコード実読分析と上流拡張提案

## 構成

```text
.
├── .github/workflows/
│   ├── shared/claude-interactive.md  # BehaviorDefinedEngine (behaviors.durable + MCP Gateway)
│   ├── agent.md                      # gh-aw 宣言的 Workflow 定義（voidzero-dev/setup-vp + vp pack）
│   └── agent.lock.yml                # gh aw compile --strict で生成（手修正しない）
├── docs/research/                    # Phase 0 調査・技術検証資料
├── src/
│   ├── protocol.ts                   # バージョン付き通信型・Valibot バリデーション
│   ├── slides/                       # ingenui コア → suraido.js 単一 LiveDeck アダプター・HTML エクスポート（プレビューと同じ suraido.js ビューアを 1 ファイルに同梱）・プロンプト構造比較
│   ├── session/                      # SQLite-backed Durable Object（WebSocket Hibernation・チャンク圧縮）
│   ├── worker/                       # Hono + oRPC (RPCHandler / Valibot) / jose JWT (Access・GitHub OIDC) / Workers AI 次回入力候補 / GitHub REST API
│   └── ui/                           # Solid 2.0 + @ui-sdk/solid + TanStack Solid Router/Query + @orpc/tanstack-query + Moonshine WASM + 隔離 iframe プレビュー
│       ├── agent-bridge.ts           # @ui-sdk/solid/agent createAgent + WebMCP registerTools（data-agent-confirm 承認ゲート）
│       └── pages/                    # / (新規会話), /conversations/$issueNumber (チャット×プレビュー), /compare (プロンプト/JSX比較)
├── tools/export-viewer-plugin.ts     # エクスポート用ビューアを単独ビルドし /export-viewer.json として出力する Vite プラグイン
├── runner/                           # ホスト側 Trusted OIDC Relay・AWF 内 Claude Bridge・ローカル検証用シミュレータ
├── skills/slide-authoring/SKILL.md   # スライド制作スキル
├── tests/                            # 単体・SQLite統合・JWTセキュリティ・oRPC・実プロセスE2E・実Chrome UIテスト
├── cloudflare.config.ts              # Cloudflare cf CLI 型付き設定（staging / production モード分離 + Workers AI + enable_request_signal）
├── vite.config.ts                    # Vite+ 統合設定（@cloudflare/vite-plugin, @solidjs/vite-plugin, Vitest, Oxlint+tsrs, Oxfmt, tsdown）
└── package.json
```

## アーキテクチャの特徴

- **Agent-ready ヘッドレス UI（`@ui-sdk/solid` × `@ui-sdk/core`）**: フォーム・チェックボックス群・タブ・ツールバー・トグル・確認ダイアログ・ボタンを Vercel Labs UI SDK の Solid 2.0 コンポーネントで構成し、`agent-bridge.ts` の `createAgent()` + `registerTools()`（WebMCP）でエージェントが `snapshot()` / `act()` から直接操作可能。送信・停止・確定保存には `data-agent-confirm` を付与し、未承認操作を拒否します。
- **型安全 RPC + キャッシュ連携**: Hono 上の `/rpc/*` に oRPC `RPCHandler` をマウント（Access JWT ミドルウェアはボディを読まず、応答は `c.newResponse(response.body, response)` で返却し `Body Already Used` を防止）。フロントエンドは **Solid 2.0 + TanStack Solid Router + TanStack Solid Query + `@orpc/tanstack-query`** でルートプリロード・URL Search Params バリデーション・キャッシュ無効化を一貫管理します。
- **リアルタイム双方向ストリーミング**: Durable Objects の **WebSocket Hibernation API** を維持し、ブラウザ (`/ws/browser/:issueNumber`) と GitHub Actions Runner (`/ws/runner/:issueNumber`) の双方向フレームを低コストで中継します。
- **指示は workflow_dispatch の入力に載せない**: Worker が送る dispatch 入力は `issue_number`・`target_repos`・`worker_ws_url`・`aw_context` だけです（入力は公開 Run ログの「Print prompt」や Artifact に残るため）。ユーザーの指示は Durable Object の `pending_inputs` 先頭に積まれ、Runner の `runner.hello` を受けて OIDC 認証済み Relay 経由の `do.input` として 1 度だけ届きます（3 段階 ACK は追指示と同じ）。Relay は Bridge 接続前に届いた入力を順に保持し、Bridge はワークフローのタスク文（`prompt.txt`）にこの最初の指示を続けたものを Claude の最初のターンにします。指示が既定 180 秒以内に届かなければ Claude を起動せず非ゼロ終了します。そのため Worker を通さず手動で起動した Run には指示がなく失敗し、gh-aw の threat-detection ジョブも指示本文を見ません。なお Claude の会話記録には指示が含まれるため、durable session のチェックポイント（`projects/`、Artifact 保持 90 日）など会話記録を収める Artifact には引き続き残ります。
- **Moonshine 日本語ストリーミング音声入力（ブラウザ WASM）**: `@moonshine-ai/moonshine-wasm`（`language: "ja"`, `max_tokens_per_second: "13.0"`）を動的ロードし、確定した発話を入力ドラフトへ追記します（自動送信は行いません）。`COOP: same-origin` / `COEP: require-corp` および `/preview.html` 側の `COEP/CORP` を設定済みです。
- **Workers AI 次回入力候補**: `cloudflare.config.ts` の `bindings.ai()` 経由で会話文脈から次回入力候補チップを提案します（`env.AI` 未接続環境では静的フォールバックに安全に降格し、クリックしてもドラフト入力のみで自動実行しません）。
- **プロンプト / スライド比較（`/compare`）**: 2 つのプロンプト案と JSX を左右の隔離 `SlidePreviewFrame` で同時描画し、`ingenui` パーサーでスライド枚数・見出し・JSX エラー差分を比較します。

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
vp run build                          # cf build --mode production（Worker + クライアント）+ vp pack（Runner CLI）
vp run build:staging                  # cf build --mode staging + vp pack
vp run dev                            # cf dev（Vite+ + Workers ランタイム統合開発サーバー）
vp run dev:staging                    # cf dev --mode staging
vp run aw:compile                     # gh aw compile .github/workflows/agent.md --strict
```

### 自動 Lint / Format / 型チェック

- **ローカルコミット時（Vite+ Commit Hooks）**: `.vite-hooks/pre-commit` が `vp staged` を実行し、`vite.config.ts` の `staged: { "*": "vp check --fix" }` によりステージ済みファイルへ Oxfmt・Oxlint 自動修正と `tsrs` 型チェックを自動適用します（`vp install` 時の `prepare` で自動有効化）。
- **Push / PR 時（GitHub Actions CI）**: `.github/workflows/lint.yml` が `voidzero-dev/setup-vp` 経由で `vp check`・`vp run knip`・Staging/Production `cf deploy --dry-run`・`vp test run` を自動実行します。

## Cloudflare 公式 GitHub App による Staging / Production デプロイ設定

デプロイは `wrangler.jsonc` やカスタム GitHub Actions デプロイワークフローを使わず、**Cloudflare 公式 GitHub App（Cloudflare Workers and Pages GitHub App / Workers Builds）** と `cloudflare.config.ts` + `cf` CLI で Staging と Production を分離運用します。

### 1. 初回 Worker 作成（任意・ブートストラップ）

```bash
vp exec cf auth login
vp run deploy:staging                 # gh-aw-generative-agent-staging を作成・デプロイ
vp run deploy:production              # gh-aw-generative-agent を作成・デプロイ
```

### 2. Cloudflare 公式 GitHub App 連携（Workers Builds）

Cloudflare Dashboard の **Workers & Pages** で **Cloudflare Workers and Pages GitHub App** をリポジトリへインストールし、同一リポジトリを以下の 2 つの Worker に接続します。

| 項目                       | Staging Worker                                       | Production Worker                             |
| -------------------------- | ---------------------------------------------------- | --------------------------------------------- |
| Worker 名                  | `gh-aw-generative-agent-staging`                     | `gh-aw-generative-agent`                      |
| Root directory             | `agent`                                              | `agent`                                       |
| 対象 Git ブランチ          | `staging`                                            | `main`                                        |
| Build command（任意）      | `pnpm exec vp check && pnpm exec vp test run`        | `pnpm exec vp check && pnpm exec vp test run` |
| Deploy command             | `pnpm exec cf deploy --mode staging`                 | `pnpm exec cf deploy --mode production`       |
| Preview command（PR ごと） | `pnpm exec cf previews deploy --mode staging`        | 無効（Staging 側でのみ Preview 発行）         |
| Durable Object 分離        | `gh-aw-generative-agent-staging` 固有 SQLite DO      | `gh-aw-generative-agent` 固有 SQLite DO       |
| `GITHUB_WORKFLOW_REF`      | `staging`                                            | `main`                                        |
| `OIDC_AUDIENCE`            | `https://gh-aw-generative-agent-staging.workers.dev` | `https://gh-aw-generative-agent.workers.dev`  |

> **補足**: `cf deploy --mode <staging|production>` は `cloudflare.config.ts` と `@cloudflare/vite-plugin`（v2 RC）を読み込み、プロジェクトローカルの `vp build --mode <staging|production>` を自動委譲して `.cloudflare/output/v1/` を生成・デプロイします。

### 3. 環境別のシークレット・変数設定

各 Worker の **Settings > Variables and Secrets** に環境ごとの値を設定してください（`cloudflare.config.ts` の `bindings.secret()` / `bindings.text()` に対応）:

- Secret: `GITHUB_TOKEN`
- Variables: `GITHUB_CENTRAL_REPO_ID`, `GITHUB_CENTRAL_OWNER`, `GITHUB_CENTRAL_REPO`, `ALLOWED_TARGET_REPOS`, `OIDC_AUDIENCE`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`

## 実機デプロイ前に確認が必要な事項

- `gh-aw` の `engine.behaviors.durable` は `v1.4.1`（prerelease, 2026-11-28）で実測コンパイル検証済みです（`v1.2.2` 安定版は未対応）。
- 実 GitHub-hosted Runner 上での Docker AWF マウント（`/tmp/gh-aw/relay:/tmp/gh-aw/relay:rw`）の UID/GID 権限と、実 Anthropic / GitHub Copilot API への `SIGINT` 中断後の同一セッション再指示の挙動は、実 GitHub Actions 環境での統合テストで確認してください。
