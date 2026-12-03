# infra — GitHub の設定を Alchemy v2 で管理する

このリポジトリの GitHub 側の設定を、コード（`alchemy.run.ts`、中身は `github.ts`）で持ちます。Worker は今までどおり `cf` CLI（`node tools/agent-deploy.mjs`）で上げ、Alchemy は GitHub だけを扱います。

| 何を                 | 中身                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| リポジトリ設定       | 今の GitHub の値をそのまま写したもの（取り込んでも何も変わらない）。書いていない項目（説明・URL・topics）は送らないので、GitHub の値が残る |
| ルールセット         | `main` と `staging`: PR 経由のみ（承認 0 件）、`jactionlint`・`betterleaks`・`vite-plus-check` が緑、force push と削除を禁止               |
| ルールセットの抜け道 | 管理者（オーナー）は **PR を通すときだけ** チェックが赤でもマージできる。直接 push は誰もできない                                          |
| Actions 変数         | `OIDC_AUDIENCE` = 本番 Worker の audience（`agent/targets.ts` から。Worker と同じ値になる）                                                |
| Actions secret       | **管理しない**。値をコードと state に通さないため、人が GitHub で設定する                                                                  |

## 使い方

```bash
gh auth login                                        # トークンは gh auth token から取る（GITHUB_TOKEN でも可）
vp run @presentation-2026/infra#plan                 # 何が変わるかを見るだけ
cd infra && vp exec alchemy deploy --stage live --adopt   # 初回：今ある設定を取り込む
cd infra && vp exec alchemy deploy --stage live           # 2 回目から
```

- **このブランチを `main` にマージしてから deploy してください。** 今の `main` の `lint.yml` ではジョブ名が `typecheck` で、`vite-plus-check` がありません。古い `lint.yml` のまま走る PR は必須チェックを満たせず、マージできなくなります。
- state は `infra/.alchemy/`（git 管理外。公開リポジトリなので）。消えても `--adopt` で取り込み直せます。リポジトリとルールセットは名前で見つけるので、二重にはできません。
- リポジトリは消さない設定（Alchemy の既定で retain）。`alchemy destroy` はルールセットと変数を消すので、Claude Code の柵（`tools/claude-guard.mjs`）が止めます。`alchemy deploy` は確認を求めます。
- `tests/github.test.ts` が、必須チェックが `lint.yml` のジョブ名と一致すること、Lint & Verify がすべての PR で走ること、承認が 0 件であることを確かめます（CI の `vp run test:infra`）。

## 未確認

- 実際の `plan` / `deploy`。このリポジトリの開発環境からは GitHub API に認証できず、`plan` は stack の読み込みと計画の組み立てまで動き、API 呼び出しで止まりました。
- 個人リポジトリで「Repository admin」を抜け道に指定できるか。GitHub が拒んだら `bypassActors` を外してください（そのときはオーナーも赤いチェックのままではマージできなくなります）。
- Alchemy v2 はまだ beta（`2.0.0-beta.88`）。依存の `@distilled.cloud/*` は effect `~4.1.7` を求め、Alchemy 本体は `~4.2.0` を求めるため、`effect@4.2.0` に揃えています（peer の警告が出ます）。
