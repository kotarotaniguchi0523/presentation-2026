# presentation-2026

Vite+（`vp` / `tsrs` / `tsdown`）モノレポ構成で、既存のプレゼンテーションスライド（`slides/`）と GitHub-native Generative Slide Agent（`agent/`）を管理するリポジトリです。

## 公開中のスライド

| スライド                               | 開く                                                                 | PDF                                                                     |
| -------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| React Tokyo LT（5分、party-game の話） | https://kotarotaniguchi0523.github.io/presentation-2026/react-tokyo/ | https://kotarotaniguchi0523.github.io/presentation-2026/react-tokyo.pdf |
| 前の登壇スライド（`slides/`）          | https://kotarotaniguchi0523.github.io/presentation-2026/deck/        | https://kotarotaniguchi0523.github.io/presentation-2026/deck.pdf        |

どちらも main にマージすると GitHub Pages（`.github/workflows/pages.yml`）が配置し直します。

## ワークスペース構成

```text
.
├── slides/                     # suraido.js 登壇スライド（GitHub Pages 公開対象）
│   ├── src/                    # index.tsx, mermaid.ts, slides.css
│   ├── decks/                  # 過去・別構成デッキ
│   ├── site/                   # ランディングページ
│   ├── theme/                  # 黒地テーマ（minorun-dark）
│   ├── tools/                  # スライド計測・コントラスト検査スクリプト
│   └── deck.pdf                # エクスポート済み PDF
├── react-tokyo/                # React Tokyo LT（5分）のデッキ。party-game の話（suraido.js、Pages の /react-tokyo/ に公開）
├── agent/                      # GitHub-native Generative Slide Agent
│   ├── cloudflare.config.ts    # Cloudflare cf CLI 設定（staging / production モード分離 + Workers AI）
│   ├── src/                    # protocol, slides(ingenui×suraido.js+compare), session(SQLite DO Hibernation), worker(Hono+oRPC+Workers AI), ui(Solid 2.0+@ui-sdk/solid+TanStack Router/Query+Moonshine WASM)
│   ├── runner/                 # Trusted OIDC Relay & Pi Interactive Bridge (pi --mode rpc)
│   ├── skills/                 # スライド制作スキル
│   ├── tests/                  # 単体・SQLite DO・JWT・oRPC・実プロセスE2E・実Chrome UIテスト
│   └── docs/research/          # Phase 0 一次資料調査・gh-aw PoC 分析
├── .github/workflows/
│   ├── lint.yml                # jactionlint + betterleaks + vp check + build + test
│   ├── pages.yml               # slides/（/deck/）と react-tokyo/（/react-tokyo/）の GitHub Pages ビルド & デプロイ
│   ├── shared/pi-interactive.md      # gh-aw BehaviorDefinedEngine（Pi 1.6.1 × Claude Sonnet 5.5）
│   ├── pi-slide-agent/               # Pi のガード拡張（読み取り専用境界・/v1beta 補正）
│   ├── agent.md / agent.lock.yml     # gh-aw 宣言的エージェント Workflow
├── .vite-hooks/                # Vite+ Git Hooks（pre-commit で自動 vp check --fix + jactionlint）
├── .agents/ & AGENTS.md        # スライド制作スキル・開発ルール
├── vite.config.ts              # ワークスペース共通 Vite+ 設定（staged, fmt, lint + tsrs）
└── pnpm-workspace.yaml
```

## よく使うコマンド（すべて `vp` で統一）

`npm` / `tsc` / `wrangler` は使用しません。依存インストール・Format・Lint・`tsrs` 型チェック・テスト・ビルドは Vite+（`vp`）で実行します。

```bash
vp install                       # 全ワークスペース依存インストール + Git Hooks 自動有効化
vp check                         # Oxfmt + Oxlint + tsrs 型チェック（slides/ & agent/ 一括）
vp check --fix                   # 自動フォーマット + Lint 自動修正 + tsrs 型チェック
vp run typecheck                 # tsrs 型チェックのみ（vp check --no-fmt --no-lint）
vp run knip                      # 未使用ファイル・エクスポート・依存関係チェック（ワークスペース全体）

# スライド（slides/）
vp run dev:slides                # スライド開発サーバー
vp run build:slides              # スライドビルド
vp run pdf:slides                # slides/dist → slides/deck.pdf 書き出し
vp run measure:slides            # 全スライド計測
vp run dev:react-tokyo           # React Tokyo LT デッキの開発サーバー
vp run build:react-tokyo         # React Tokyo LT デッキのビルド

# Generative Slide Agent（agent/）
vp run dev:agent                 # cf dev（Vite+ + Workers ランタイム統合開発サーバー）
vp run dev:agent:staging         # cf dev --mode staging
vp run build:agent               # cf build --mode production + vp pack（Runner CLI）
vp run build:agent:staging       # cf build --mode staging + vp pack
vp run test:agent                # Vitest 全テスト（単体・SQLite DO・JWT・実プロセスE2E・実Chrome）
vp run mutate:agent              # @mizchi/mutator によるミューテーションテスト（コア・認証・秘匿マスク）
vp run mutate:agent:diff         # origin/main との差分に対するミューテーションテスト
vp run aw:compile                # gh aw compile .github/workflows/agent.md --strict
```

## 自動 Lint / Format / セキュリティ検査（Git Hooks & CI）

- **pre-commit**（[`.vite-hooks/pre-commit`](./.vite-hooks/pre-commit)）: `vp staged`（ステージ済みファイルに `vp check --fix` = Oxfmt + Oxlint + `tsrs`）＋ `jactionlint --staged`
- **pre-push**（[`.vite-hooks/pre-push`](./.vite-hooks/pre-push)）: `jactionlint` ＋ `vp check` ＋ `betterleaks`
- **CI**（[`.github/workflows/lint.yml`](./.github/workflows/lint.yml)）: `jactionlint` / `betterleaks` / `vp check` / `slides` ビルド / `agent` Staging・Production `cf deploy --dry-run` / `agent` 全テストを自動実行

## Cloudflare 公式 GitHub App による Staging / Production デプロイ

`agent/` の Cloudflare Workers デプロイは `wrangler.jsonc` を使わず、**Cloudflare 公式 GitHub App（Cloudflare Workers and Pages GitHub App / Workers Builds）** と `agent/cloudflare.config.ts` + `cf` CLI で Staging と Production を分離します。

| 項目              | Staging Worker                                | Production Worker                       |
| ----------------- | --------------------------------------------- | --------------------------------------- |
| Worker 名         | `gh-aw-generative-agent-staging`              | `gh-aw-generative-agent`                |
| Root directory    | `agent`                                       | `agent`                                 |
| 対象 Git ブランチ | `staging`                                     | `main`                                  |
| Deploy command    | `pnpm exec cf deploy --mode staging`          | `pnpm exec cf deploy --mode production` |
| Preview command   | `pnpm exec cf previews deploy --mode staging` | 無効（Staging 側で PR プレビュー発行）  |

詳細は [`agent/README.md`](./agent/README.md) を参照してください。
