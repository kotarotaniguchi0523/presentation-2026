#!/usr/bin/env node
// Generative Slide Agent のデプロイ。このリポジトリから本番の Worker に届く、ただ一つの正規の道。
//
//   node tools/agent-deploy.mjs check  [--mode production|staging]
//   node tools/agent-deploy.mjs deploy [--mode production|staging] --confirm <worker 名>
//                                      [--secrets-file <path>]   初回など、secret を一緒に上げるとき
//
// check は読むだけ（ビルドと dry-run はする）。deploy は check を全部やり直し、一つでも ✗ があれば止まる。
// 通れば check でビルドしたものをそのまま（--prebuilt）上げ、届いたかを確かめる。
//
// 守る約束は一つ：**本番 Worker のコードは、ワークフローの参照先（production なら origin/main）と同じ
// コミットから作る**。Worker はワークフローを main から起動するので、ずれると新旧が噛み合わない。
// だから deploy は「main にマージ済みのコミットをチェックアウトしている」ときしか動かない。
//
// Worker の変数（GITHUB_CENTRAL_* など）はデプロイしたマシンの環境変数から入る。空のまま上げると、
// ダッシュボードで入れた値も空で上書きされる。agent/.env.<mode>（git 管理外）か環境変数で渡す。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = path.join(ROOT, "agent");
const WORKFLOW_SOURCE = ".github/workflows/agent.md";
const WORKFLOW_LOCK = ".github/workflows/agent.lock.yml";
const WORKFLOW_FILE = "agent.lock.yml";
const BUILT_CONFIG = path.join(AGENT, ".cloudflare/output/v1/workers/default/worker.config.json");

export const MODES = {
  production: { worker: "gh-aw-generative-agent", ref: "main", build: "build" },
  staging: { worker: "gh-aw-generative-agent-staging", ref: "staging", build: "build:staging" },
};

/** 空だと Worker が動かない変数。cloudflare.config.ts の bindings.text() に対応する。 */
export const REQUIRED_VARS = [
  "GITHUB_CENTRAL_REPO_ID",
  "GITHUB_CENTRAL_OWNER",
  "GITHUB_CENTRAL_REPO",
  "ALLOWED_TARGET_REPOS",
  "CF_ACCESS_TEAM_DOMAIN",
  "CF_ACCESS_AUD",
];

/** 人が確かめるしかないもの。check の最後に毎回並べる。 */
export const MANUAL_ITEMS = [
  "Cloudflare Access: アプリの許可ポリシーが自分のメールだけになっているか",
  "Cloudflare Access: /ws/runner/* と /api/health が Access を通らずに届くか（runner は GitHub OIDC で入る）",
  "Workers Builds を使うなら: そのビルド環境変数にも上の必須変数が入っているか（入っていないと main へのマージで空の値が上がる）",
];

/**
 * KEY=VALUE の .env を読む。`export ` 前置き、コメント、引用符に対応する。値は展開しない。
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnvFile(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    env[m[1]] = value;
  }
  return env;
}

/**
 * git の remote URL から owner/repo を取り出す（https・ssh・プロキシ経由のどれでも）。
 * @param {string} url
 */
export function parseRemote(url) {
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * 変数の中身の問題を並べる。空のものと、git の remote と食い違うもの。
 * @param {Record<string, string | undefined>} env
 * @param {{owner: string, repo: string} | null} remote
 * @returns {string[]}
 */
export function varProblems(env, remote) {
  const problems = [];
  for (const name of REQUIRED_VARS) {
    if (!env[name]?.trim()) problems.push(`${name} が空`);
  }
  if (remote && env.GITHUB_CENTRAL_OWNER && env.GITHUB_CENTRAL_REPO) {
    const configured = `${env.GITHUB_CENTRAL_OWNER}/${env.GITHUB_CENTRAL_REPO}`;
    if (configured.toLowerCase() !== `${remote.owner}/${remote.repo}`.toLowerCase()) {
      problems.push(
        `GITHUB_CENTRAL_OWNER/REPO (${configured}) が origin (${remote.owner}/${remote.repo}) と違う`,
      );
    }
  }
  if (env.GITHUB_CENTRAL_REPO_ID?.trim() && !/^\d+$/.test(env.GITHUB_CENTRAL_REPO_ID.trim())) {
    problems.push("GITHUB_CENTRAL_REPO_ID が数字でない");
  }
  const team = env.CF_ACCESS_TEAM_DOMAIN?.trim();
  if (team && !/^(https?:\/\/)?[a-z0-9-]+\.cloudflareaccess\.com\/?$/i.test(team)) {
    problems.push("CF_ACCESS_TEAM_DOMAIN が <team>.cloudflareaccess.com の形でない");
  }
  return problems;
}

/**
 * lock ファイル 1 行目のメタデータ。
 * @param {string} lockText
 * @returns {{compiler_version?: string, strict?: boolean} | null}
 */
export function lockMetadata(lockText) {
  const m = /^# gh-aw-metadata: (\{.*\})$/m.exec(lockText);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/**
 * ビルド結果（worker.config.json）に焼き込まれた変数が、渡した値と同じかを確かめる。
 * 入力が正しくても、ビルドのキャッシュや別の環境で古い・空の値が残っていれば上がってしまうため。
 * @param {{env?: Record<string, {type: string, value?: string}>}} config
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function builtVarProblems(config, env) {
  const problems = [];
  for (const name of REQUIRED_VARS) {
    const built = config.env?.[name];
    if (built?.type !== "text") problems.push(`${name} がビルドに無い`);
    else if ((built.value ?? "") !== (env[name] ?? "")) problems.push(`${name} がビルドと食い違う`);
  }
  return problems;
}

/**
 * deploy の出力から公開 URL を拾う。workers.dev の URL はアカウントのサブドメインを含むので、
 * Worker 名からは作れない。
 * @param {string} output
 * @returns {string | null}
 */
export function deployedUrl(output) {
  return /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i.exec(output)?.[0] ?? null;
}

/**
 * 判定。deploy では pending（マージ待ち）も止める。
 * @param {{status: "ok" | "fail" | "warn" | "pending"}[]} results
 * @param {{forDeploy: boolean}} opts
 */
export function blocking(results, { forDeploy }) {
  return results.filter((r) => r.status === "fail" || (forDeploy && r.status === "pending"));
}

// ---------------------------------------------------------------------------
// 実行部

const isWindows = process.platform === "win32";

function run(cmd, args, { cwd = ROOT, env = process.env, quiet = true } = {}) {
  const out = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: isWindows,
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  return {
    ok: out.status === 0,
    status: out.status,
    stdout: out.stdout ?? "",
    stderr: out.stderr ?? "",
    error: out.error,
  };
}

function ghApi(endpoint) {
  const out = run("gh", ["api", "-X", "GET", endpoint, "-i"]);
  if (out.error) return { status: null, body: null };
  const statusLine = /^HTTP\/[\d.]+ (\d{3})/m.exec(out.stdout);
  const bodyStart = out.stdout.search(/\r?\n\r?\n/);
  let body = null;
  try {
    body = JSON.parse(out.stdout.slice(bodyStart).trim());
  } catch {
    // 本文なし
  }
  return { status: statusLine ? Number(statusLine[1]) : null, body };
}

function parseArgs(argv) {
  const [command = "check", ...rest] = argv;
  const opts = { command, mode: "production", confirm: null, secretsFile: null };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--mode") opts.mode = rest[++i];
    else if (rest[i] === "--confirm") opts.confirm = rest[++i];
    else if (rest[i] === "--secrets-file") opts.secretsFile = path.resolve(rest[++i] ?? "");
    else throw new Error(`知らない引数: ${rest[i]}`);
  }
  if (!["check", "deploy"].includes(opts.command))
    throw new Error(`知らないコマンド: ${opts.command}`);
  if (!MODES[opts.mode]) throw new Error(`--mode は production か staging: ${opts.mode}`);
  return opts;
}

function loadEnv(mode) {
  const file = path.join(AGENT, `.env.${mode}`);
  const fromFile = fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, "utf8")) : {};
  // 環境変数が優先。空の環境変数でファイルの値を消さない。
  const merged = { ...fromFile };
  for (const [k, v] of Object.entries(process.env)) if (v) merged[k] = v;
  return {
    env: { ...process.env, ...merged },
    file: fs.existsSync(file) ? path.relative(ROOT, file) : null,
  };
}

async function collect(opts) {
  const target = MODES[opts.mode];
  const results = [];
  const add = (name, status, detail = "") => {
    results.push({ name, status, detail });
    const mark = { ok: "✓", fail: "✗", warn: "⚠", pending: "…" }[status];
    console.log(`${mark} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  // 1. 作業ツリーと参照先
  const dirty = run("git", ["status", "--porcelain"]).stdout.trim();
  add("作業ツリーがきれい", dirty ? "fail" : "ok", dirty ? "コミットしていない変更がある" : "");
  const remote = parseRemote(run("git", ["remote", "get-url", "origin"]).stdout);
  const fetched = run("git", ["fetch", "--quiet", "origin", target.ref]);
  const head = run("git", ["rev-parse", "HEAD"]).stdout.trim();
  const refSha = fetched.ok ? run("git", ["rev-parse", "FETCH_HEAD"]).stdout.trim() : "";
  if (!fetched.ok) {
    add(
      `origin/${target.ref} が存在する`,
      "fail",
      `${target.ref} ブランチがない。Worker が起動するワークフローの参照先`,
    );
  } else if (head === refSha) {
    add(`HEAD が origin/${target.ref} と同じ`, "ok", head.slice(0, 7));
  } else {
    const merged = run("git", ["merge-base", "--is-ancestor", "HEAD", refSha]).ok;
    add(
      `HEAD が origin/${target.ref} と同じ`,
      "pending",
      merged
        ? `HEAD は ${target.ref} に入っているが先頭ではない。git checkout ${target.ref} && git pull してから deploy`
        : `まだ ${target.ref} に入っていない。PR をマージしてから ${target.ref} で deploy`,
    );
  }

  // 2. ワークフローの lock が source と一致
  const lockText = fs.readFileSync(path.join(ROOT, WORKFLOW_LOCK), "utf8");
  const meta = lockMetadata(lockText);
  const version = run("gh", ["aw", "version"]);
  const installed = /v\d+\.\d+\.\d+/.exec(version.stdout + version.stderr)?.[0];
  if (!meta?.strict) {
    add("lock が --strict でコンパイル済み", "fail", "vp run aw:compile で作り直す");
  } else if (!installed) {
    add(
      "lock が agent.md と一致",
      "fail",
      `gh aw ${meta.compiler_version} が無いので確かめられない（gh extension install github/gh-aw）`,
    );
  } else if (installed !== meta.compiler_version) {
    add(
      "lock が agent.md と一致",
      "fail",
      `gh aw ${installed} では lock (${meta.compiler_version}) と比べられない`,
    );
  } else {
    const compiled = run("gh", ["aw", "compile", WORKFLOW_SOURCE, "--strict"]);
    const changed = !run("git", ["diff", "--quiet", "--", WORKFLOW_LOCK]).ok;
    add(
      "lock が agent.md と一致",
      compiled.ok && !changed ? "ok" : "fail",
      !compiled.ok
        ? compiled.stderr.trim().split("\n").at(-1)
        : changed
          ? "作り直した lock をコミットする"
          : "",
    );
  }

  // 3. Worker の変数
  const { env, file } = loadEnv(opts.mode);
  const problems = varProblems(env, remote);
  add(
    "Worker の必須変数",
    problems.length ? "fail" : "ok",
    problems.length ? problems.join("、") : (file ?? "環境変数"),
  );
  if (remote && env.GITHUB_CENTRAL_REPO_ID && !problems.length) {
    const repo = ghApi(`repos/${remote.owner}/${remote.repo}`);
    if (repo.body?.id != null) {
      const same = String(repo.body.id) === env.GITHUB_CENTRAL_REPO_ID.trim();
      add(
        "GITHUB_CENTRAL_REPO_ID が GitHub と一致",
        same ? "ok" : "fail",
        same ? "" : `GitHub では ${repo.body.id}`,
      );
    } else {
      add("GITHUB_CENTRAL_REPO_ID が GitHub と一致", "warn", "gh api で確かめられなかった");
    }
  }

  // 3b. secret のファイル（中身は読まない。存在と、git に入らないことだけ）
  if (opts.secretsFile) {
    const inRepo = !path.relative(ROOT, opts.secretsFile).startsWith("..");
    const exists = fs.existsSync(opts.secretsFile);
    const ignored = !inRepo || run("git", ["check-ignore", "-q", opts.secretsFile]).ok;
    add(
      "--secrets-file",
      exists && ignored ? "ok" : "fail",
      !exists ? "ファイルが無い" : !ignored ? "git に入りうる場所にある。リポジトリの外に置く" : "",
    );
  }

  // 4. 品質ゲートとビルド（ここでビルドしたものを deploy がそのまま上げる）
  let builtConfig = null;
  const gates = [
    ["型・lint・format", "vp", ["check"]],
    ["未使用コード (knip)", "vp", ["run", "knip"]],
    ["agent のテスト", "vp", ["run", "test:agent"]],
    [`${opts.mode} ビルド`, "vp", ["run", `@presentation-2026/agent#${target.build}`]],
    [
      "デプロイの dry-run",
      "vp",
      ["exec", "cf", "deploy", "--dry-run", "--prebuilt", "--mode", opts.mode],
    ],
  ];
  for (const [name, cmd, args] of gates) {
    const cwd = args.includes("cf") ? AGENT : ROOT;
    const out = run(cmd, args, { cwd, env });
    add(
      name,
      out.ok ? "ok" : "fail",
      out.ok ? "" : (out.stderr || out.stdout).trim().split("\n").slice(-3).join(" / "),
    );
    if (!out.ok) break;
    if (name === `${opts.mode} ビルド`) {
      let built = ["ビルド結果が読めない"];
      try {
        builtConfig = JSON.parse(fs.readFileSync(BUILT_CONFIG, "utf8"));
        built = builtVarProblems(builtConfig, env);
      } catch {
        // 上の既定のまま
      }
      add(
        "ビルドに焼き込まれた変数",
        built.length ? "fail" : "ok",
        built.length ? built.join("、") : "",
      );
      if (built.length) break;
    }
  }

  // 5. GitHub 側
  if (remote) {
    const repoPath = `repos/${remote.owner}/${remote.repo}`;
    let active = 0;
    let known = true;
    for (const status of ["in_progress", "queued", "waiting", "pending"]) {
      const runs = ghApi(
        `${repoPath}/actions/workflows/${WORKFLOW_FILE}/runs?status=${status}&per_page=1`,
      );
      if (runs.status === 404) break; // ワークフローがまだ main に無い
      if (runs.status !== 200) known = false;
      active += runs.body?.total_count ?? 0;
    }
    if (!known)
      add("実行中の Run がない", "warn", "gh api で確かめられなかった。Actions タブを見る");
    else
      add(
        "実行中の Run がない",
        active ? "fail" : "ok",
        active ? `${active} 件。終わるか止めてから` : "",
      );

    // relay と復元はこの Actions 変数で OIDC トークンを取り、Worker は自分の OIDC_AUDIENCE と比べる
    const audience = builtConfig?.env?.OIDC_AUDIENCE?.value;
    if (audience) {
      const variable = ghApi(`${repoPath}/actions/variables/OIDC_AUDIENCE`);
      const value = variable.body?.value;
      add(
        "Actions 変数 OIDC_AUDIENCE が Worker と一致",
        variable.status === 200
          ? value === audience
            ? "ok"
            : "fail"
          : variable.status === 404
            ? "fail"
            : "warn",
        variable.status === 200
          ? value === audience
            ? ""
            : `Actions は ${value}、Worker は ${audience}`
          : variable.status === 404
            ? `infra の alchemy deploy で入れるか、Actions → Variables に OIDC_AUDIENCE=${audience} を登録する`
            : "権限が無く確かめられない",
      );
    }

    // Pi (Claude Sonnet 5.5 through AWF's api-proxy) and the threat detector both use it.
    const secret = ghApi(`${repoPath}/actions/secrets/ANTHROPIC_API_KEY`);
    add(
      "Actions secret ANTHROPIC_API_KEY",
      secret.status === 200 ? "ok" : secret.status === 404 ? "fail" : "warn",
      secret.status === 404
        ? "Settings → Secrets and variables → Actions に登録する"
        : secret.status === 200
          ? ""
          : "権限が無く確かめられない",
    );
  }

  // 6. Cloudflare 側（認証があるときだけ）
  const secrets = run(
    "vp",
    ["exec", "cf", "workers", "secrets", "list", "--worker", target.worker],
    { cwd: AGENT, env },
  );
  if (!secrets.ok) {
    add(
      "Worker secret GITHUB_TOKEN",
      "warn",
      opts.secretsFile
        ? "Cloudflare で確かめられない。--secrets-file のものが deploy で一緒に上がる"
        : "Cloudflare で確かめられない。初回は Worker がまだ無いので、deploy に --secrets-file を付ける",
    );
  } else {
    const has = /\bGITHUB_TOKEN\b/.test(secrets.stdout);
    add(
      "Worker secret GITHUB_TOKEN",
      has ? "ok" : "fail",
      has
        ? ""
        : `ダッシュボードか vp exec cf workers secrets update GITHUB_TOKEN --worker ${target.worker} で人が設定する`,
    );
  }

  console.log("\n人が確かめること:");
  for (const item of MANUAL_ITEMS) console.log(`  - ${item}`);
  return { results, env, head };
}

async function smoke(base) {
  if (!base)
    return "⚠ 公開 URL が分からず /api/health を確かめていない（agent/.env.<mode> に AGENT_URL を書くと確かめる）";
  const url = new URL("/api/health", base).href;
  try {
    const res = await fetch(url, { redirect: "manual" });
    if (res.status === 200) return `✓ ${url} が 200 を返した`;
    if (res.status >= 300 && res.status < 400)
      return `⚠ ${url} は Access のログインへ転送された（/api/health を Access の対象外にすると確かめられる）`;
    return `✗ ${url} が ${res.status}`;
  } catch (err) {
    return `✗ ${url} に届かない: ${err instanceof Error ? err.message : err}`;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const target = MODES[opts.mode];
  console.log(`agent-deploy ${opts.command} (${opts.mode} → ${target.worker})\n`);
  const { results, env, head } = await collect(opts);
  const blockers = blocking(results, { forDeploy: opts.command === "deploy" });

  if (opts.command === "check") {
    const pending = results.some((r) => r.status === "pending");
    console.log(
      blockers.length
        ? `\n✗ ${blockers.length} 件を直すまでデプロイできません。`
        : pending
          ? `\n… チェックは通りました。${target.ref} にマージしてから、${target.ref} で deploy してください。`
          : `\n✓ デプロイできます: node tools/agent-deploy.mjs deploy --mode ${opts.mode} --confirm ${target.worker}`,
    );
    process.exit(blockers.length ? 1 : 0);
  }

  if (blockers.length) {
    console.error(
      `\n✗ ${blockers.map((b) => b.name).join("、")} のため止めました。何も上げていません。`,
    );
    process.exit(1);
  }
  if (opts.confirm !== target.worker) {
    console.error(
      `\n✗ 上げる先の確認として --confirm ${target.worker} を付けてください。何も上げていません。`,
    );
    process.exit(1);
  }
  const sha = head.slice(0, 12);
  const deployed = run(
    "vp",
    [
      "exec",
      "cf",
      "deploy",
      "--prebuilt",
      "--mode",
      opts.mode,
      "--tag",
      sha,
      "--message",
      `agent-deploy ${sha}`,
      ...(opts.secretsFile ? ["--secrets-file", opts.secretsFile] : []),
    ],
    { cwd: AGENT, env },
  );
  process.stdout.write(deployed.stdout);
  process.stderr.write(deployed.stderr);
  if (!deployed.ok) {
    console.error("\n✗ cf deploy が失敗しました。上の出力を見てください。");
    process.exit(1);
  }
  console.log(`\n✓ ${target.worker} を ${sha}（origin/${target.ref} と同じ）で更新しました。`);
  console.log(await smoke(env.AGENT_URL || deployedUrl(deployed.stdout + deployed.stderr)));
  if (results.some((r) => r.name === "Worker secret GITHUB_TOKEN" && r.status === "warn")) {
    console.log(
      "GITHUB_TOKEN を確かめられていません。もう一度 check して ✓ になるか見てください。",
    );
  }
  console.log("同じ会話で Run を 2 回続け、2 回目が前回の続きから始まるか確かめてください。");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`✗ ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  });
}
