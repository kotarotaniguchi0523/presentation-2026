# infra — GitHub の設定を Alchemy v2 で管理する

このリポジトリの GitHub 側の設定をコードで持ちます（`alchemy.run.ts`、中身は `github.ts`）。`main` にマージすると、CI（`.github/workflows/github-settings.yml`）が反映します。Worker は今までどおり `cf` CLI（`node tools/agent-deploy.mjs`）で上げ、Alchemy は GitHub だけを扱います。

| 何を                   | 中身                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| リポジトリ設定         | 今の GitHub の値をそのまま写したもの（取り込んでも何も変わらない）。書いていない項目（説明・URL・topics）は送らないので、GitHub の値が残る |
| ルールセット           | `main` と `staging`: PR 経由のみ（承認 0 件）、`jactionlint`・`betterleaks`・`vite-plus-check` が緑、force push と削除を禁止               |
| ルールセットの抜け道   | 管理者（オーナー）は **PR を通すときだけ** チェックが赤でもマージできる。直接 push は誰もできない                                          |
| 環境 `github-settings` | CI が反映に使う環境。`main` からしか使えない。反映用トークン `ALCHEMY_GITHUB_TOKEN` はこの環境の secret に置く                             |
| Actions 変数           | `OIDC_AUDIENCE` = 本番 Worker の audience（`agent/targets.ts` から。Worker と同じ値になる）                                                |
| Actions secret         | **管理しない**。値をコードに通さないため、人が GitHub で設定する                                                                           |

## CI/CD の流れ

- **PR**: Lint & Verify の `vite-plus-check` が `vp run test:infra` を流します。必須チェックが `lint.yml` のジョブ名と一致すること、Lint & Verify がすべての PR で走ること、承認が 0 件であること、反映用トークンが `main` 限定の環境のジョブにしか渡らないことを確かめます。PR では GitHub に何も書きません。
- **`main` への push**（`infra/**`・`agent/targets.ts`・ワークフロー・lockfile が変わったとき）と手動実行: `github-settings` 環境のジョブが `plan` をジョブのサマリーに書き、続けて `deploy` で反映します。トークンが未設定なら、何もせずに成功で終わります。

state は持ちません。毎回 GitHub の今の設定を名前で読み、宣言どおりに揃えます。CI のまっさらなランナーでも手元でも同じ結果になり、state の置き場所を用意する必要も、なくす心配もありません。代わりに、**宣言を消したり名前を変えたりしても、GitHub 側の古いものは消えません**（名前を変えたルールセットは古い方も効き続けます）。GitHub の画面で消してください。

## 最初の一回（手元で）

CI 用のトークンを置く前に、環境の保護（`main` 限定）を手元から先にかけます。トークンを先に置くと、保護のない環境に置くことになるからです。

1. このブランチを `main` にマージする。今の `main` の `lint.yml` ではジョブ名が `typecheck` で `vite-plus-check` がないので、先にルールセットを入れると、古い `lint.yml` で走る PR が必須チェックを満たせなくなります。
2. 手元で反映する。

   ```bash
   gh auth login                            # トークンは gh auth token から取る
   vp run @presentation-2026/infra#plan     # 何が変わるかを見るだけ
   vp run @presentation-2026/infra#apply    # 反映（Claude Code の柵が確認を求める）
   ```

3. Fine-grained personal access token を作る。
   - 対象はこのリポジトリだけにする。
   - 権限: Administration（read/write）、Environments（read/write）、Variables（read/write）。Metadata（read）は自動で付きます。
   - 有効期限を付ける。
4. Settings → Environments → `github-settings` で、手順 2 によって「Deployment branches: main」になっていることを確かめる。
5. その環境の secret `ALCHEMY_GITHUB_TOKEN` に、手順 3 のトークンを登録する。リポジトリの secret には置かないでください。どのブランチのワークフローからでも読めてしまいます。

これ以降は `main` へのマージだけで反映されます。必須チェックのジョブ名を変える PR は、変更前の名前を待ったままになるので、一度だけオーナーの抜け道でマージしてください。

## 未確認

- 実際の `plan` / `deploy`、CI での反映、環境の保護。この開発環境からは GitHub API に認証できません。`plan` は stack の読み込みと計画の組み立てまで動き、API 呼び出しで止まりました。
- トークンの権限は GitHub のドキュメントに基づく見込みです。足りなければ `plan` が 403 で止まり、どの API かが出ます。
- 個人リポジトリで「Repository admin」を抜け道に指定できるか。GitHub が拒んだら `bypassActors` を外してください（そのときはオーナーも赤いチェックのままではマージできなくなります）。
- Alchemy v2 はまだ beta（`2.0.0-beta.88`）です。依存の `@distilled.cloud/*` は effect `~4.1.7` を、Alchemy 本体は `~4.2.0` を求めるため、`effect@4.2.0` に揃えています（peer の警告が出ます）。
