# クイック修正の Gemini 鍵を Federated Credentials で減らせるか

- 調査日: 2026-12-17（文書を読んだだけ。実 IAM・secret・デプロイは変えていない）
- 対象: Worker のクイック修正（`src/worker/fast-path/providers.ts` の `loadGeminiModels` → `@google/genai/web` 3.6.1、Worker secret `GEMINI_API_KEY`）
- 対象外: Actions → Worker の GitHub OIDC、Actions 内 Pi の認証（AWF api-proxy の `GEMINI_API_KEY`）、GitHub App の権限。どれも別の経路で、この案では変わらない。

## 結論

使える見込みはある。ただし接続先を Gemini Developer API（`generativelanguage.googleapis.com`）から **Vertex AI**（`aiplatform.googleapis.com`）に移す必要があり、`cf` と `@cloudflare/workers-types` の更新も前提になる。binding はオープンベータ（2026-12-16〜）なので、API キーの経路を残したまま段階的に試す。

## 仕組み（Cloudflare の文書より）

- Cloudflare がアカウントごとの issuer（`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>/federated`）で 5 分有効の OIDC JWT に署名し、Google STS で交換する。トークンは Worker の外のメモリにだけあり、`Authorization` も Worker の外で付く。サービスアカウント借用（1 時間トークン、55 分キャッシュ）か直接アクセス（約 3 分キャッシュ）。
- API は `env.<BINDING>.fetch(input, init)` だけ。宛先は `*.googleapis.com` の HTTPS に限られ（STS・iamcredentials・oauth2 は除く）、呼び出し側の `Authorization`・`X-Goog-Api-Key`・`key=` は取り除かれる。本文はバッファせずにストリームされるので、`streamGenerateContent?alt=sse` も通る見込み（AbortSignal が binding を越えて伝わるかは未確認）。
- クレーム: `sub=worker:<WORKER_ID>`（Worker 名ではなく不変のスクリプト ID）、`execution`（`deployed` / `preview`）、`worker_id`、`version_id`、`preview_id`。Preview は `worker:<WORKER_ID>:preview:<PREVIEW_ID>`。
- 制約: binding を持つ Worker には Version URL が出ない。ローカル開発では署名できない（`:dev` サブジェクトは「予定」）。料金と Free プランで使えるかは文書に無く未確認。
- 出典: <https://developers.cloudflare.com/workers/configuration/federated-credentials/google-cloud/>、<https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/>、<https://developers.cloudflare.com/changelog/post/2026-12-16-federated-credential-bindings/>

## このリポジトリとの照合

| 項目                       | 現状                                                                                                                                     | 必要なこと                                                                                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cf` CLI / 設定            | `cf@1.0.0-rc.7`（`@cloudflare/config@1.0.0-rc.5`）には `oidcToken` だけで `federatedCredential` が無い                                   | `cf` 1.1.x（`bindings.federatedCredential({ provider: "gcp", workloadIdentityProvider, serviceAccount?, scopes? })`）へ更新                                                                                                                                                           |
| 型                         | `@cloudflare/workers-types@5.20261128.1` に `GcpCredentialBinding` が無い                                                                | `5.20261208.1` 以降                                                                                                                                                                                                                                                                   |
| SDK                        | `@google/genai/web` 3.6.1 は Vertex モードでも `apiKey` 必須、`project`/`location` を渡すと例外。`httpOptions.fetch`・`headers` は使える | `vertexai: true`、ダミーの `apiKey`（binding が取り除く）、`httpOptions.fetch` に binding の `fetch` を渡し、モデルを `projects/<P>/locations/global/publishers/google/models/gemini-4-neon` で指定（SDK がモデル名をそのままパスにする挙動に依存するので、SDK 更新ごとに確認が要る） |
| モデル                     | `gemini-4-neon`（Developer API）                                                                                                         | Vertex AI でも GA（`global`/`us`/`eu`）。ただし「検証済みのエンタープライズ顧客、一部リージョン」の注記あり。プロジェクトで使えるかは要確認                                                                                                                                           |
| Developer API のまま OAuth | —                                                                                                                                        | ユーザーの ADC と `x-goog-user-project` の例しか無く、連携した principal のトークンが通るかは未確認。採らない                                                                                                                                                                         |

## 最小権限と環境ごとの信頼条件

- 付与は `aiplatform.endpoints.predict` だけのカスタムロールを、プロジェクトに対して `principal://…/subject/worker:<ID>` へ（`roles/aiplatform.user` は広すぎる）。カスタムロールだけで呼べるかは未確認。
- Worker 名ではクレームを絞れないので、`gh-aw-generative-agent` と `gh-aw-generative-agent-staging` それぞれの Worker ID を取り、provider の条件を環境ごとに分ける。
  - production: `assertion.sub == 'worker:<PROD_ID>' && assertion.execution == 'deployed'`
  - staging: 別の provider（または別の IAM バインド）で `worker:<STAGING_ID>`
  - Preview: `assertion.execution == 'preview'` かつ staging の ID だけ。`sub` の前方一致は Preview まで通るので使わない。

## 段階移行案（既存の API キー経路は残す）

1. `cf` 1.1.x・workers-types 5.20261208 以降へ上げ、型だけ通す（binding はまだ宣言しない）。
2. GCP 側を用意する（`iam`・`sts`・`aiplatform` API、Workload Identity pool、Cloudflare の issuer を provider に、上のカスタムロール）。これは人が行う。
3. 任意の binding `GEMINI_GCP` を宣言し、`providers.ts` に Vertex 経路を足す。`FAST_PATH_GEMINI_AUTH=apikey|vertex`（既定 `apikey`）で切り替え、`vertex` で binding がエラーを返したときは、`GEMINI_API_KEY` があるときだけ API キー経路に戻す。UI の「Gemini」切替の出し方は、どちらかの経路が使えるかで決める。
4. `vp run deploy:agent:preview`（staging Worker の Preview）で確かめ、`tools/fast-path-eval.ts` で品質とレイテンシを比べる。次に staging、最後に production。
5. production で安定したら Worker の `GEMINI_API_KEY` を消し、キーを無効化する。Actions 側（Pi と脅威検出）の `GEMINI_API_KEY` はこの案の対象外。

## 残るリスク

ベータの仕様変更と料金が未確認であること、`gemini-4-neon` の Vertex 提供条件、SDK の回避策が内部挙動に依存すること、binding を持つと Version URL が出なくなること、ローカルでは確かめられないこと、課金が AI Studio から GCP 請求へ移ること。
