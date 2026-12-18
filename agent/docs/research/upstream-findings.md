# Phase 0 上流調査・一次資料収集レポート

> Claude Code 時代（gh-aw v1.4.1）の調査です。エージェントは Pi に移りました: [`pi-migration.md`](./pi-migration.md)

- 収集日: 2026-11-28 (JST)
- 基準仕様: `gh-aw-generative-agent-spec.md`（§0, §2, §6, §7, §8, §9, §10, §11, §12, §15, §17, §19）
- 原則: すべてのバージョン・API・制約は公式ドキュメントおよび実際のソースコード・npm レジストリから確認した事実のみを記載する。未確認項目は「要実機確認」として明示する。

---

## 1. 確定・固定バージョン一覧（2026-11-28 時点）

| コンポーネント               | パッケージ / リポジトリ                                                          | 確認済み安定版 / タグ                        | 状態・備考                                                                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| gh-aw CLI / Compiler         | `github/gh-aw`                                                                   | `v1.4.1` (prerelease) / `v1.2.2` (stable)    | `behaviors.durable` は `v1.4.1` で実測コンパイル検証済み（`v1.2.2` は未対応）                                                                                |
| MCP Gateway                  | `github/gh-aw-mcpg`                                                              | `v0.5.15`                                    | `ghcr.io/github/gh-aw-mcpg` / `awmg` CLI                                                                                                                     |
| Claude Code CLI              | `@anthropic-ai/claude-code`                                                      | `2.1.332`                                    | `gh-aw` 既定ピンおよび npm 最新版確認                                                                                                                        |
| ingenui                      | `ingenui`                                                                        | `0.0.3`                                      | `ingenui/schema`, `ingenui/server`, `ingenui/react`, `ingenui`                                                                                               |
| ingenui Parser Core          | `@ingenui/incremental-jsx-parser`                                                | `0.0.3`                                      | `@ingenui/incremental-jsx-parser/core`（React 非依存）                                                                                                       |
| suraido.js                   | `suraido.js` (`L4Ph/suraido`)                                                    | `0.5.0`                                      | `Deck`, `deck`, `slide`, `Step`, `Pad`, `Center`, `Cols`, `blocks`                                                                                           |
| Worker / RPC Framework       | `hono` / `@orpc/server` / `@orpc/client` / `@orpc/tanstack-query`                | `4.13.23` / `2.0.0-beta.55`                  | Cloudflare Workers 向け Hono + oRPC (`RPCHandler`, `c.newResponse`, `enable_request_signal`)                                                                 |
| JWT / JWKS 検証              | `jose`                                                                           | `6.2.18`                                     | Cloudflare Access JWT・GitHub Actions OIDC JWT の RS256 署名・Claims・JWKS 検証                                                                              |
| Cloudflare CLI / Vite Plugin | `cf` / `@cloudflare/vite-plugin` / `@cloudflare/workers-types`                   | `1.0.0-rc.6` / `2.0.0-rc.6` / `5.20261128.1` | `cloudflare.config.ts`（`staging`/`production` 分離 + Workers AI `bindings.ai()`）・Wrangler 非依存・SQLite-backed DO Hibernation                            |
| ホスト UI                    | `solid-js` / `@solidjs/web` / `@tanstack/solid-router` / `@tanstack/solid-query` | `2.0.4` / `2.0.0-rc.12` / `6.0.0-rc.6`       | Solid 2.0 + ルートプリロード・URL Search Params 検証・oRPC キャッシュ連携（suraido.js は iframe 内でネイティブ描画）                                         |
| ヘッドレス UI / Agent Bridge | `@ui-sdk/core` / `@ui-sdk/solid`                                                 | `0.1.0-beta.19`                              | Vercel Labs UI SDK（Solid 2.0 対応・`Field`/`Input`/`Textarea`/`CheckboxGroup`/`Tabs`/`Toolbar`/`Toggle`/`AlertDialog`/`Button`・`createAgent` / WebMCP）    |
| スキーマ検証                 | `valibot`                                                                        | `1.5.0`                                      | 通信境界・oRPC 入出力・URL Search Params・JWT Claims の厳格バリデーション（軽量・Tree-shakeable）                                                            |
| 統合ツールチェーン           | `vite-plus` (`vp`)                                                               | `1.8.0`                                      | Vite `8.3.8` / Rolldown `1.2.19` / Vitest `5.1.1` / Oxlint `1.94.0` / Oxfmt `0.79.0` / `tsrs` `7.1.0-beta.tsrs4` / `tsdown` `0.23.4`（`npm` / `tsc` 非使用） |
| 未使用検出                   | `knip`                                                                           | `6.49.0`                                     | §14 準拠の未使用コード・依存検出                                                                                                                             |
| ミューテーションテスト       | `@mizchi/mutator`                                                                | `0.5.5`                                      | Vite+ / Vitest 5 対応・oxc 計装・差分駆動ミューテーションテスト                                                                                              |
| ブラウザ検証                 | `playwright-core`                                                                | `1.65.1`                                     | §10・§16 の実 Chrome 描画・レスポンシブ・キーボード・`agent.snapshot()`/`agent.act()` 検証                                                                   |
| 音声認識                     | `@moonshine-ai/moonshine-wasm`                                                   | `0.1.6`                                      | `language: "ja"`, `max_tokens_per_second: "13.0"`（ドラフト追記のみ・自動送信なし・COOP/COEP 対応）                                                          |

oRPC v2 はまだベータ（`2.0.0-beta.55`）。v1 とは通信形式が違うので、Worker と UI は同じデプロイで替える。デプロイ前から開いていたタブは、再読み込みするまで RPC が失敗する。

---

## 2. コンポーネント別・実ソースコード確認結果

### 2.1 `uhyo/ingenui` (`0.0.3`) & `@ingenui/incremental-jsx-parser` (`0.0.3`)

ソースコード（`packages/incremental-jsx-parser/src/core.ts`, `ast.ts`, `packages/ingenui/src/schema.ts`, `server.ts`, `splitter.ts`, `message-model.ts`）を実読して確認した正確な API:

1. **React 非依存コア (`@ingenui/incremental-jsx-parser/core`)**:
   - `createParser({ mismatchedTag, onJsxError, checks })` → `{ write(chunk), end(), getTree(): readonly Node[], subscribe(listener): Unsubscribe }`
   - AST ノード型: `ElementNode` (`kind: "element"`, `id`, `tag`, `props`, `children`, `status: "open" | "closed"`), `FragmentNode`, `TextNode`, `ExpressionNode`, `VariableNode`, `PendingNode`
   - 確定済みノードは freeze されスナップショット間で同一参照を保持する。
   - `FORBIDDEN_SEGMENTS` (`__proto__`, `constructor`, `prototype`) と `UNSUPPORTED_EXPRESSION` により、任意式実行・プロトタイプ汚染をパーサー層で遮断。
   - `createSchemaChecks(options)` により、許可タグ・コンポーネントカタログ・Props 型をパース時に検証し、`onJsxError` へ通知。
2. **共有スキーマ (`ingenui/schema`)**:
   - `defineGenUiSchema({ elements, components, variableTypes, actions, dynamicActions, mismatchedTag })` — 純粋データ、React 非依存。
   - サーバー（プロンプト生成・ストリーム検証）とクライアント（suraido.js 描画アダプター）で同一スキーマを共有可能。
3. **サーバー側ユーティリティ (`ingenui/server`)**:
   - `formatGenUiPrompt(schema, options)`: モデル向けシステムプロンプト契約を生成。
   - `createGenUiValidator(schema)` / `validateGenUiMessage(schema, text)` / `pipeGenUi`: React 非依存で ` ```ui+jsx ` フェンス分割とパース時エラー検出を実行。
4. **`ui+jsx` フェンス分割の仕様（`packages/ingenui/src/splitter.ts`）**:
   - 開きフェンスは `^ {0,3}(`{3,})[ \t]_ui\+jsx[ \t]_$`（3 個以上のバッククォート + `ui+jsx`）。
   - 通常のコードフェンス（` ```tsx ` 等）内の `ui+jsx` を誤認識しない。
   - `ui+jsx` ブロック内は閉じフェンスのプレフィックスになり得ないことが確定した時点で文字単位に逐次 `ui` シンクへ流すため、チャンク境界がフェンス途中・タグ途中で分割されても低遅延かつ決定論的に動作する。
   - 注: `createFenceSplitter` は `ingenui` の内部モジュール（`exports` 未公開）のため、アプリ側では公開 API である `ingenui/server` の検証機能と、CommonMark 準拠の軽量ストリーミング `ui+jsx` スプリッタ（または `createParser` への直接接続）を利用する。

### 2.2 `L4Ph/suraido` (`suraido.js@0.5.0`)

ソースコード（`packages/suraido/src/deck.tsx`, `dom.ts`, `nav.ts`, `layout.tsx`, `blocks.tsx`, `index.ts`）を実読して確認した正確な API と動的更新手法:

1. **公開エクスポート**:
   - `Deck`, `deck`, `slide`, `Step`, `flushSync`, `render`
   - レイアウト: `Pad`, `Center`, `Cols`, `Full`, `Body`
   - ブロック: `Cover`, `Divider`, `Points`, `Side`, `Stat`, `Lead`, `Matrix`, `Code`, `Aside`, `Figure`
2. **スライド更新フック**:
   - `slide({ path }, ({ update, signal, after }) => () => ...)` が現行 `0.5.0` でそのまま利用可能。
   - `signal` はスライドがアンマウントされるときに `abort()` される `AbortSignal` なので、ingenui ストア購読解除を安全に紐づけられる。
3. **単一 `Deck` の動的スライド追加・改訂（重要発見）**:
   - 標準 `deck(slides)` は `Deck` クラスコンポーネントを 1 回 `render(<Deck slides={slides} />, host)` する設計であり、`Deck.paths` はコンストラクタ初期値として 1 回のみ計算される。
   - しかし `Deck` クラス自身が公開エクスポートされており、かつ `dom.ts` の `patch()` は「同じコンポーネントクラス (`v.type === inst.type`) ならアンマウントせずインプレースで DOM をパッチする」仕様になっている。
   - よって `class LiveDeck extends Deck` という極めて薄いラッパー（約 40 行）を作るだけで、**suraido.js 本体へのフォークなしに**:
     - スライド追加時に `this.props.slides` と `this.paths` を同期更新し `this.setState({})` で pager (`1 / N`) と overview を更新しつつ、**現在閲覧中のスライド `this.state.i` の DOM インスタンス・Step・フォーカスを一切破棄せず維持**できる。
     - 同一スライド内のストリーミング増分は各 `SlideComponent` 内の `update()` で局所パッチされる。
     - 改訂（新 revision）でスライド数が減少して現在位置を超過した場合のみ `this.state.i` を安全にクランプする。
   - 将来的な上流 PR 候補: `DeckContext` に `setSlides(next: SlideComponent[])` を追加する小規模提案。

### 2.3 `github/gh-aw` (`v1.4.1` prerelease / `v1.2.2` stable) & `github/gh-aw-mcpg` (`v0.5.15`)

詳細は [`gh-aw-bidirectional-poc.md`](./gh-aw-bidirectional-poc.md) を参照。要点:

- **組み込み Durable Engine とカスタムハーネスの非互換**: `pkg/workflow/engine_durable_sessions.go:45` で確定確認。
- **共有インポートエンジン（`BehaviorDefinedEngine`）の `behaviors.durable`**: `pkg/workflow/behavior_defined_engine_durable.go` により、`engine.durable` とカスタム双方向ハーネスの併用が **`gh-aw v1.4.1`（prerelease, 2026-11-28）で実測コンパイル検証済み**（`v1.2.2` 安定版では `engine.behaviors` 未対応）。
- **Claude Code CLI フラグ実測確認（`code.claude.com/docs/en/cli-reference` & `gh-aw/pkg/workflow/claude_engine.go:253`）**: `--print`, `--no-chrome`, `--strict-mcp-config`, `--mcp-config`, `--permission-mode dontAsk`, `--allowed-tools`, `--disallowed-tools`, `--input-format stream-json`, `--output-format stream-json`, `--include-partial-messages`, `--replay-user-messages`, `--verbose`, `--resume <uuid>` を確認。
- **MCP Gateway (`gh-aw-mcpg` v0.5.15)**:
  - ルートモード HTTP ゲートウェイ、ツール単位 `allowed:` フィルタ、Payload Offloading（既定閾値 524,288 bytes → `/tmp/gh-aw/mcp-payloads`）、DIFC / WASM Guards (`--guards-mode`, `--guard-policy-json`)、OpenTelemetry (`--otlp-endpoint`) を提供。
  - **重要制約（§9.1 確認）**: DIFC は MCP Gateway を通過するツール通信に適用され、ホスト Relay → Cloudflare Worker 間のプレビュー WebSocket には自動適用されない。したがって Relay 側で明示的なサニタイズ・シークレットマスク・サイズ制限を実装する。

### 2.4 GitHub Issue Artifacts API & Actions Artifacts（§10）

- **GitHub Issue Artifacts REST API**（`docs.github.com/en/rest/issues/artifacts`、2026-09 公開確認）:
  - `POST /repos/{owner}/{repo}/issues/{issue_number}/artifacts`
  - `type: "embedded_html"` を指定し `body` に HTML ソースを渡すと、GitHub Issue 上にプレビュー可能な HTML Artifact として紐づけられる（`html_url` が返る）。`type: "generic"` で JSX ソースも保存可能。
  - GitHub App installation token / user token / fine-grained PAT に対応（要 `issues: write`）。
  - `GET /repos/{owner}/{repo}/issues/{issue_number}/artifacts` は裸の配列を返す（`Link` ヘッダなし、ページサイズ最大 100）。
- **フォールバック方針**: リポジトリ設定・機能提供範囲で Issue Artifacts API が `403`/`404` を返す場合は、Actions Artifacts API（`GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts`）へフォールバックする設計とする。

### 2.5 GitHub Actions OIDC & Cloudflare Workers / Durable Objects（§5, §11）

- **GitHub Actions OIDC**:
  - 発行元: `https://token.actions.githubusercontent.com`
  - JWKS: `https://token.actions.githubusercontent.com/.well-known/jwks`（RS256）
  - 検証必須 Claims: `iss`, `aud`（Worker 固有の audience）, `exp`, `nbf`, `repository_id`, `workflow_ref`, `run_id`, `run_attempt`
  - `permissions: id-token: write` を Workflow 側（ホストステップ）に付与し、AWF コンテナへは `ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN` を絶対に渡さない。
- **Cloudflare Workers + SQLite-backed Durable Objects（`cf@1.0.0-rc.6` + `@cloudflare/vite-plugin@2.0.0-rc.6`）**:
  - `cloudflare.config.ts` で `exports: { ConversationSessionDO: exports.durableObject({ storage: "sqlite" }) }` を宣言し、`({ mode, isPreview })` 関数形式で `staging`（`gh-aw-generative-agent-staging`）と `production`（`gh-aw-generative-agent`）を分離。Wrangler (`wrangler.jsonc`) には依存しない。
  - デプロイは Cloudflare 公式 GitHub App（Workers Builds）から各環境の Worker に対して `pnpm exec cf deploy --mode staging` / `pnpm exec cf deploy --mode production`（PR プレビューは `pnpm exec cf previews deploy --mode staging`）を実行する構成。
  - WebSocket Hibernation API (`this.ctx.acceptWebSocket(ws, tags)`, `webSocketMessage`, `webSocketClose`, `webSocketError`, `ws.serializeAttachment` / `ws.deserializeAttachment`) により、アイドル時の Duration 課金を抑止。
  - ストレージは `this.ctx.storage.sql`（SQLite）のみを使用し、D1 / R2 / KV / Queues / Redis は一切追加しない（§5.4 準拠）。
  - Cloudflare Access JWT は `Cf-Access-Jwt-Assertion` ヘッダ（または Cookie `CF_Authorization`）を Access Team の `/cdn-cgi/access/certs` JWKS で署名・`aud`・`iss`・`exp` 検証し、HTTP と WebSocket Upgrade の両方に適用する。

### 2.6 後続機能の確認状況（§12, §18 — 初期 MVP スコープ外）

- **`slide.community`**: 公式サイトの公開 MCP 仕様・認証方式・公開権限のエンドポイント詳細は外部検索からは一次仕様が確認できなかったため、**要実機確認**として扱い、API 仕様を捏造しない。Phase 4 着手前に公式仕様を直接確認する。
- **Moonshine Japanese Streaming WASM**: `moonshine-ai/moonshine` `v0.1.6` で日本語ストリーミングモデル `moonshine-streaming-tiny-ja` (27.0M, MIT) および `small` が提供されており、npm パッケージ `@moonshine-ai/moonshine-wasm@0.1.6` / `@moonshine-ai/moonshine-js@0.1.29` が実在することを確認。実ブラウザ（Firefox / Chromium / Safari / モバイル）での性能・認識精度評価は Phase 4 で実施。
- **コスト・利用規約の確認事項（§15 Phase 0, §17）**:
  - Claude Code の CI 実行には `ANTHROPIC_API_KEY`（API 従量課金）または `copilot-requests: write`（GitHub Copilot 推論課金）または Anthropic WIF が必要。**個人サブスクリプション OAuth トークンは `gh-aw` 公式ドキュメントで明確に非サポート**（`Subscription OAuth tokens are unsupported`）。
  - GitHub Actions 課金（プライベートリポジトリの無料枠超過時の分数課金）、Artifact 保存容量・保持期間（1〜90 日、リポジトリ/Org ポリシー上限あり）、Cloudflare Workers / SQLite-backed DO のリクエスト・ストレージ・Duration 課金を前提に、短いアイドルタイムアウトと実行終了時の確実な Runner 停止を組み込む。
