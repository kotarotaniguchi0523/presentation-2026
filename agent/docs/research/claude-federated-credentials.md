# クイック修正の Claude を、鍵を置かずに呼ぶ

- 調査・実装日: 2026-12-17
- 対象: Worker のクイック修正（`src/worker/fast-path/providers.ts` の `createClaudeProvider`）
- 対象外: Actions → Worker の GitHub OIDC、Actions 内 Pi の認証（AWF api-proxy の `ANTHROPIC_API_KEY`）、GitHub App の権限。どれも別の経路で、変えていない。

## 結論

Cloudflare Workers の federated credential binding は、2026-12-16 から `provider: "anthropic"` をネイティブに持つ（ベータ）。Worker の OIDC トークンを Cloudflare が Anthropic Workload Identity Federation で短期トークンに替え、Worker の外でリクエストに付ける。Worker のコードもダッシュボードも API キーを持たない。

先に調べた Google Cloud（Vertex AI）経由の Gemini 案は、接続先の移行・SDK の内部挙動への依存・提供条件の制約があった。Claude なら Claude API（`api.anthropic.com`）にそのまま届き、公式 SDK を `fetch` の差し替えだけで使えるので、こちらを実装した。既存の Workers AI と Gemini（`GEMINI_API_KEY`）の経路はそのまま残る。

出典: <https://developers.cloudflare.com/workers/configuration/federated-credentials/anthropic/>、<https://developers.cloudflare.com/changelog/post/2026-12-16-federated-credential-bindings/>、<https://platform.claude.com/docs/en/manage-claude/workload-identity-federation>

## 実装

| 場所                   | 内容                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare.config.ts` | `CLAUDE_ORGANIZATION_ID` と `CLAUDE_FEDERATION_RULE_ID` がデプロイ時の環境にあるときだけ `CLAUDE: bindings.federatedCredential({ provider: "anthropic", … })` を宣言する（任意で `CLAUDE_WORKSPACE_ID`・`CLAUDE_SERVICE_ACCOUNT_ID`）。無ければ宣言せず、今のデプロイは何も変わらない                                                                                                       |
| `providers.ts`         | `@anthropic-ai/sdk` 1.20.0 を初回利用時に動的 import し、`apiKey: "binding"`（プレースホルダ）と `fetch: (url, init) => env.CLAUDE.fetch(url, init)` で作る。`claude-sonnet-5-5`、`output_config.effort: "low"`、server-side fallback（`server-side-fallback-2026-07-01` + `fallbacks: "default"`）。断られたまま終わった応答（`stop_reason: "refusal"`）は失敗として扱い、デッキは変えない |
| `orpc.ts` / UI         | `provider: "claude"`。`CLAUDE` が無ければ `claude_not_configured`。設定 API の `quickEdit.claudeModel`（`FAST_PATH_CLAUDE_MODEL`、既定 `claude-sonnet-5-5`）があるときだけ、画面のモデル切替に Claude が出る                                                                                                                                                                                |
| 依存                   | `cf` 1.0.0-rc.7 → 1.1.0（`federated_credentials` のアップロードに対応）、`@cloudflare/vite-plugin` 2.0.0-rc.7 → 2.0.3（同時期の版）、`@anthropic-ai/sdk` 1.20.0 を追加。いずれも完全一致で固定                                                                                                                                                                                              |

## Anthropic 側の設定（人が行う。このリポジトリからは変えていない）

1. Worker を一度デプロイして、Worker ID を確かめる。staging（`gh-aw-generative-agent-staging`）と production（`gh-aw-generative-agent`）は別の ID になる。
2. Claude Console の Workload identity（または `ant` の Admin API）で次を作る。
   - issuer: `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>/federated`（JWKS は OIDC discovery）。`oidc_tokens` 用の `/accounts/<ACCOUNT_ID>` は信頼しない。
   - service account: クイック修正用に 1 つ。Default 以外の workspace を使うなら、その workspace に加える（加えないと交換が理由の分からない `401` になる）。
   - federation rule: 環境ごとに 1 つ。subject は `worker:<WORKER_ID>` の完全一致（末尾に `*` を付けると Preview も通る）、条件 `claims.execution == "deployed"`、scope は `workspace:inference` だけ。
3. `agent/.env.production`（staging は `agent/.env.staging`）に `CLAUDE_ORGANIZATION_ID` と `CLAUDE_FEDERATION_RULE_ID`（必要なら `CLAUDE_WORKSPACE_ID`）を書き、`agent-deploy` でデプロイする。これらは secret ではない。

Preview を確かめるときは、別の federation rule（`worker:<STAGING_WORKER_ID>:preview:*` かつ `execution == "preview"`）を staging の Worker にだけ作る。

## 確かめたこと

- `bindings.federatedCredential({ provider: "anthropic", organizationId, federationRuleId, workspaceId?, serviceAccountId? })` の型は `@cloudflare/config` 1.1.1 / 1.2.0 にあり、`cf` 1.1.0 は `federated_credentials` を Worker のアップロードに含める（パッケージの中身で確認）。`vp check` の型検査と staging / production のビルドが通る。`CLAUDE_*` を与えて `cf build` すると `worker.config.json` に `CLAUDE: {type: "federated-credential", provider: "anthropic", organizationId, federationRuleId}` が出て、与えなければ出ない。
- 単体テスト: SDK のリクエストは `env.CLAUDE.fetch` だけを通り（グローバルの `fetch` は呼ばれない）、`https://api.anthropic.com/v1/messages` に `Authorization: Bearer binding`（プレースホルダ、binding が取り除く）・`anthropic-beta: server-side-fallback-2026-07-01`・`effort: low`・`fallbacks: "default"` で届く。断られた応答は失敗になる。
- API テスト: `CLAUDE` が無ければ `claude_not_configured` で会話を確保しない。あれば Claude の返答をスライドとして検証して反映し、要約に「Claude claude-sonnet-5-5」と出る。

## 未検証・注意

- 実際の Anthropic 組織での交換、実 Claude API の応答、workerd 上での SDK の動作と CPU 時間（Workers Free の 10 ms）は未確認。テストは Node 上で binding の `fetch` を偽物にしたもの。
- binding はベータ。料金と Free プランで使えるかは Cloudflare の文書に記載が無い。
- この binding を持つ Worker には Version URL が出ない。ローカル開発（`cf dev`）では署名できないので、`CLAUDE_*` を設定しない（Claude は出ない）。
- binding が交換を拒んだとき SDK は `APIConnectionError`（原因は `error.cause.message` の `anthropic_exchange_denied` など）を投げ、クイック修正は `provider_failed` になる。理由は Claude Console の認証ログで見る。
