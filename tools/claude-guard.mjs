#!/usr/bin/env node
// Claude Code の PreToolUse フック（.claude/settings.json から呼ぶ）。
//
// デプロイまわりで「勝手にやってはいけないこと」を止める事故防止柵。コマンド文字列を見て判定するだけで、
// セキュリティ境界ではない（bash -c や変数展開で書けばすり抜けられる）。止めたいのは悪意ではなく、
// 手順を飛ばした近道。
//
//   deny … 本番への近道（cf/wrangler の deploy、deploy:* スクリプト、secrets の書き換え）、
//          main/staging への push、--no-verify、force push、lock ファイルの手書き、
//          コマンドラインに置かれた秘密情報、秘密情報ファイル（.dev.vars、secrets*.env）を読むこと
//   ask  … 正規の道（node tools/agent-deploy.mjs deploy、alchemy deploy）、PR のマージ、
//          ワークフローの手動起動、ロールバック。人が確かめてから進む
//   deny … alchemy destroy / nuke / unsafe（GitHub の設定を消す）
//
// 判定できないものは何も返さない（通常の許可フローに任せる）。

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEPLOY_SCRIPT = "tools/agent-deploy.mjs";
const PROTECTED_BRANCHES = new Set(["main", "staging"]);
const SKILL_HINT =
  "デプロイは agent-deploy スキル（node tools/agent-deploy.mjs）を通してください。";

/** 秘密情報の形。runner/session-checkpoint.ts の検査と同じ系統。 */
const CREDENTIAL_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** 前置きのラッパー。これを外した先が本当のコマンド。 */
const WRAPPERS = new Map([
  ["vp", ["exec"]],
  ["pnpm", ["exec", "dlx"]],
  ["npx", []],
  ["bunx", []],
  ["env", []],
  ["command", []],
  ["exec", []],
  ["time", []],
  ["sudo", []],
]);

/**
 * シェルの単語分割（引用符とバックスラッシュだけ）。演算子 `&& || ; | &` と改行で区切った
 * セグメントの配列を返す。リダイレクトはトークンとして残す。
 * @param {string} command
 * @returns {string[][]}
 */
export function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let current = "";
  let quote = null;
  let started = false;
  /** 次の改行のあとに本文が来るヒアドキュメント。シェルに食わせるものだけ中身もコマンドとして読む。 */
  const heredocs = [];
  const pushToken = () => {
    if (started) tokens.push(current);
    current = "";
    started = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      started = true;
    } else if (ch === "<" && command.startsWith("<<", i) && !command.startsWith("<<<", i)) {
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(command.slice(i));
      if (!m) {
        current += ch;
        started = true;
        continue;
      }
      pushToken();
      heredocs.push({ delimiter: m[2], strip: m[0].startsWith("<<-"), from: segments.length });
      i += m[0].length - 1;
    } else if (ch === "\n" && heredocs.length > 0) {
      pushSegment();
      // `bash <<EOF` も `cat <<EOF | sh` も、本文はシェルが実行する
      const shell = (doc) =>
        segments.slice(doc.from).some((seg) => SHELLS.has(path.basename(unwrap(seg)[0] ?? "")));
      for (const doc of heredocs.splice(0)) {
        const runs = shell(doc);
        const lines = [];
        let end = command.indexOf("\n", i + 1);
        for (;;) {
          const line = command.slice(i + 1, end === -1 ? undefined : end);
          i = end === -1 ? command.length : end;
          if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
          lines.push(line);
          if (end === -1) break;
          end = command.indexOf("\n", i + 1);
        }
        if (runs) segments.push(...splitSegments(lines.join("\n")));
      }
    } else if (ch === "\n" || ch === ";" || ch === "&" || ch === "|") {
      pushSegment();
    } else if (ch === "(" || ch === ")" || ch === "`") {
      pushSegment();
    } else if (ch === " " || ch === "\t") {
      pushToken();
    } else {
      current += ch;
      started = true;
    }
  }
  pushSegment();
  return segments;
}

/** ヒアドキュメントの本文をコマンドとして読むプログラム。 */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** `A=1 vp exec cf deploy` → `["cf", "deploy"]`。 */
function unwrap(tokens) {
  let rest = tokens;
  for (;;) {
    while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) rest = rest.slice(1);
    if (rest.length === 0) return rest;
    const program = path.basename(rest[0]);
    if (program === "timeout") {
      rest = rest.slice(1).filter((t, i) => i > 0 || !/^\d/.test(t));
      continue;
    }
    const subs = WRAPPERS.get(program);
    if (!subs) return rest;
    if (subs.length === 0) {
      rest = rest.slice(1).filter((t, i) => !(i === 0 && t.startsWith("-")));
      continue;
    }
    if (subs.includes(rest[1] ?? "")) {
      rest = rest.slice(2);
      continue;
    }
    return rest;
  }
}

const positionals = (tokens) => tokens.filter((t) => !t.startsWith("-"));

/** 秘密情報を置くファイル（.dev.vars、secrets*.env|json）。中身を会話に出さない。 */
export const isSecretFile = (p) =>
  /^(\.dev\.vars.*|.*secrets?[^/]*\.(env|json))$/i.test(path.basename(p.replaceAll("\\", "/")));

/** ファイルの中身を出力に出すコマンド。 */
const READERS = new Set(
  "cat less more head tail bat grep rg egrep fgrep sed awk strings xxd od hexdump base64 jq yq cut sort uniq nl tac diff cmp source . python python3 node bun deno cp mv scp rsync curl".split(
    " ",
  ),
);

function secretDeny() {
  return {
    decision: "deny",
    reason:
      "秘密情報のファイルです。中身を読んだり写したりしないでください（会話とログに残ります）。" +
      "deploy には node tools/agent-deploy.mjs deploy --secrets-file <path> でパスだけ渡します。",
  };
}
const isLockPath = (p) =>
  /(^|\/)\.github\/workflows\/[^/]+\.lock\.yml$/.test(p.replaceAll("\\", "/"));

/** @returns {{decision: "deny" | "ask", reason: string} | null} */
function judgeSegment(raw, context) {
  const tokens = unwrap(raw);
  if (tokens.length === 0) return null;
  const program = path.basename(tokens[0]);
  const args = tokens.slice(1);
  const words = positionals(args);

  // 秘密情報のファイルを読む（agent-deploy にパスを渡すのは別）
  const deployScript = program === "node" && args.some((a) => a.endsWith(DEPLOY_SCRIPT));
  if (!deployScript) {
    if (READERS.has(program) && args.some(isSecretFile)) return secretDeny();
    if (
      raw.some(
        (t, i) =>
          (t === "<" && isSecretFile(raw[i + 1] ?? "")) ||
          (/^<./.test(t) && !t.startsWith("<<") && isSecretFile(t.slice(1))),
      )
    )
      return secretDeny();
  }

  // lock ファイルへの書き込み（リダイレクト・sed -i・cp/mv/tee）
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    const target = /^\d?>>?$/.test(t)
      ? raw[i + 1]
      : /^\d?>>?./.test(t)
        ? t.replace(/^\d?>>?/, "")
        : null;
    if (target && isLockPath(target)) return lockDeny();
  }
  if (["sed", "perl"].includes(program) && args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
    if (args.some(isLockPath)) return lockDeny();
  }
  // cp/mv/install は最後の引数だけが書き込み先。lock から読み出すコピーは止めない。
  const destinations = ["cp", "mv", "install"].includes(program)
    ? positionals(args).slice(-1)
    : ["tee", "truncate"].includes(program)
      ? positionals(args)
      : [];
  if (destinations.some(isLockPath)) return lockDeny();

  if (program === "cf" || program === "wrangler") {
    const sub = words.join(" ");
    const help = args.some((a) => a === "--help" || a === "-h");
    if (help) return null;
    const dryRun = args.includes("--dry-run");
    if (/\b(secrets?|secret)\b.*\b(update|put|delete|bulk-edit|bulk)\b/.test(sub)) {
      return {
        decision: "deny",
        reason:
          "Worker の secret は人が自分で設定してください（値が会話とログに残るため）。" +
          "設定済みかどうかは node tools/agent-deploy.mjs check が確かめます。",
      };
    }
    if (/\brollback\b/.test(sub)) {
      return { decision: "ask", reason: "Worker のロールバックです。本当に戻しますか？" };
    }
    if (words.includes("deploy") && !dryRun) {
      return { decision: "deny", reason: `Worker を直接デプロイしようとしています。${SKILL_HINT}` };
    }
    return null;
  }

  if (program === "alchemy") {
    if (args.some((a) => a === "--help" || a === "-h")) return null;
    const command = words[0];
    if (["destroy", "nuke", "unsafe"].includes(command ?? "")) {
      return {
        decision: "deny",
        reason:
          "alchemy の destroy は GitHub のルールセットや変数を消します。人が自分で実行してください。",
      };
    }
    if (
      command === "deploy" ||
      (command === "state" && /\b(delete|rm|remove|clear|import)\b/.test(words.join(" ")))
    ) {
      return {
        decision: "ask",
        reason:
          "GitHub のリポジトリ設定・ルールセット・Actions 変数を書き換えます（infra/alchemy.run.ts）。先に plan を見ましたか？",
      };
    }
    return null;
  }

  if (["vp", "pnpm", "npm", "yarn", "bun"].includes(program)) {
    const runIndex = args.indexOf("run");
    const scripts =
      runIndex >= 0 ? positionals(args.slice(runIndex + 1)) : program === "yarn" ? words : [];
    for (const script of scripts) {
      if (/(^|#)apply$/.test(script)) {
        return {
          decision: "ask",
          reason:
            "infra の apply は GitHub のリポジトリ設定・ルールセット・Actions 変数を書き換えます。先に plan を見ましたか？",
        };
      }
      if (!/deploy/.test(script)) continue;
      if (/:dry$/.test(script) || /:check$/.test(script)) continue;
      return {
        decision: "deny",
        reason: `デプロイ用スクリプト ${script} の直接実行です。${SKILL_HINT}`,
      };
    }
    return null;
  }

  if (program === "node" || program === "bun" || program === "deno") {
    const script = words[0] ?? "";
    if (script.replaceAll("\\", "/").endsWith(DEPLOY_SCRIPT) && words[1] === "deploy") {
      return {
        decision: "ask",
        reason:
          "本番（または staging）の Worker を更新します。事前チェックが全部通っていることを確認して承認してください。",
      };
    }
    return null;
  }

  if (program === "git") {
    const sub = words[0];
    if ((sub === "commit" || sub === "push" || sub === "merge") && args.includes("--no-verify")) {
      return {
        decision: "deny",
        reason:
          "--no-verify で git フック（vp check・knip・秘密情報の検査）を飛ばそうとしています。",
      };
    }
    if (sub === "push") return judgePush(args, context);
    return null;
  }

  if (program === "gh") {
    const joined = words.join(" ");
    if (
      /^pr merge\b/.test(joined) ||
      (words[0] === "api" && /\/pulls\/\d+\/merge\b|\/merges\b/.test(joined))
    ) {
      return {
        decision: "ask",
        reason: "PR をマージします。main へのマージはワークフローの本番反映と同じです。",
      };
    }
    if (
      /^workflow run\b/.test(joined) ||
      /^run rerun\b/.test(joined) ||
      (words[0] === "api" && /\/dispatches\b|\/rerun\b/.test(joined))
    ) {
      return {
        decision: "ask",
        reason: "GitHub Actions を手動で起動します（実際の Claude が動き、利用料がかかります）。",
      };
    }
    return null;
  }
  return null;
}

function lockDeny() {
  return {
    decision: "deny",
    reason:
      "agent.lock.yml は gh aw compile の生成物です。.github/workflows/agent.md を直してから " +
      "vp run aw:compile で作り直してください。",
  };
}

function judgePush(args, context) {
  if (args.includes("--all") || args.includes("--mirror")) {
    return { decision: "deny", reason: "--all / --mirror の push は main/staging も動かします。" };
  }
  const force = args.some(
    (a) => a === "-f" || a === "--force" || /^--force-with-lease/.test(a) || /^\+/.test(a),
  );
  const refs = positionals(args).slice(2); // "push" と remote の後ろが refspec
  const targets = refs.map((ref) => {
    const dest = ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref;
    return dest.replace(/^\+/, "").replace(/^refs\/heads\//, "");
  });
  if (targets.length === 0 && context.currentBranch) targets.push(context.currentBranch);
  const hit = targets.find(
    (t) =>
      PROTECTED_BRANCHES.has(t) ||
      (t === "HEAD" && PROTECTED_BRANCHES.has(context.currentBranch ?? "")),
  );
  if (hit) {
    return {
      decision: "deny",
      reason: `${hit === "HEAD" ? context.currentBranch : hit} への直接 push です。PR を作ってマージしてください（main は本番ワークフローの参照先です）。`,
    };
  }
  if (force) {
    return { decision: "ask", reason: "force push です。リモートの履歴を書き換えます。" };
  }
  return null;
}

/**
 * フック入力から判定する。
 * @param {{tool_name?: string, tool_input?: Record<string, unknown>}} input
 * @param {{currentBranch?: string}} [context]
 * @returns {{decision: "deny" | "ask", reason: string} | null}
 */
export function decide(input, context = {}) {
  const tool = input.tool_name ?? "";
  const toolInput = input.tool_input ?? {};
  if (["Read", "Grep"].includes(tool)) {
    const file = String(toolInput.file_path ?? toolInput.path ?? "");
    return file && isSecretFile(file) ? secretDeny() : null;
  }
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const file = String(toolInput.file_path ?? toolInput.notebook_path ?? "");
    if (isSecretFile(file)) return secretDeny();
    return isLockPath(file) ? lockDeny() : null;
  }
  if (tool !== "Bash") return null;
  const command = String(toolInput.command ?? "");
  if (CREDENTIAL_PATTERNS.some((re) => re.test(command))) {
    return {
      decision: "deny",
      reason:
        "コマンドに API キーかトークンらしき値が入っています。秘密情報は .env か secret ストアに置き、コマンドに書かないでください。",
    };
  }
  let ask = null;
  for (const segment of splitSegments(command)) {
    const verdict = judgeSegment(segment, context);
    if (verdict?.decision === "deny") return verdict;
    ask ??= verdict;
  }
  return ask;
}

function currentBranch(cwd) {
  const out = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : undefined;
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return; // 読めない入力は判定しない
  }
  const needsBranch =
    input.tool_name === "Bash" && /\bpush\b/.test(String(input.tool_input?.command ?? ""));
  const verdict = decide(input, needsBranch ? { currentBranch: currentBranch(input.cwd) } : {});
  if (!verdict) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: verdict.decision,
        permissionDecisionReason: verdict.reason,
      },
    }),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
