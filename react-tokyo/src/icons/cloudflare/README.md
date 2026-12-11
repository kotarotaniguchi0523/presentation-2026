# Cloudflare の製品アイコン

ここの SVG は、Cloudflare のドキュメントのリポジトリにあるアイコンをそのまま写したもの。Cloudflare が自分の構成図（Reference Architecture）で使っているのと同じ絵。

- 出どころ: <https://github.com/cloudflare/cloudflare-docs/tree/be6b99486f2366d33d2185f54be8af0ad98e1197/src/icons>（2026-12-11 に取得）
- ライセンス: CC BY 4.0（同じフォルダの LICENSE）。© Cloudflare, Inc.
- 変えたこと: なし。色は描くときに付ける（`src/drawio.tsx` が Cloudflare の構成図と同じオレンジ #f6821f で塗る）
- 10枚目では `analytics.svg` と `logs.svg` を見出しの前に置く（`src/index.tsx` の `ProductIcon` が同じオレンジで塗る）

| ファイル                 | 図での役         | 選んだ理由                                                                  |
| ------------------------ | ---------------- | --------------------------------------------------------------------------- |
| `workers.svg`            | Worker           | Workers の製品アイコン                                                      |
| `durable-objects.svg`    | ルーム（DO）     | Durable Objects の製品アイコン                                              |
| `analytics.svg`          | Analytics Engine | Cloudflare の構成図で Workers Analytics Engine に使っている円グラフ         |
| `logs.svg`               | Workers Logs     | Logs の製品アイコン                                                         |
| `waf.svg`                | Rate Limiting    | Rate Limiting 専用のアイコンはない。レート制限のルールが入っている WAF の絵 |
| `cache.svg`              | 静的アセット     | 専用のアイコンはない。エッジのキャッシュから配る CDN の絵                   |
| `version-management.svg` | Workers Builds   | 専用のアイコンはない。Worker の版を出し分ける機能の絵                       |

製品のアイコンは、npm の `@cloudflare/component-icon`（BSD-3-Clause、Cloudflare のダッシュボードの UI 用）と、それを一覧にした OSS の kyouheicf/cf-icons（<https://cf-icons.pages.dev/>）にもある。こちらは 16px の画面部品用の絵で、Cloudflare の構成図に使われているのはドキュメントの方なので、ドキュメントの方を使った。
