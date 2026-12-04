// node --test tools/
import assert from "node:assert/strict";
import { test } from "node:test";

import { decide, splitSegments } from "./claude-guard.mjs";

const bash = (command, context) => decide({ tool_name: "Bash", tool_input: { command } }, context);
const verdict = (command, context) => bash(command, context)?.decision ?? "pass";

test("splitSegments は演算子で区切り、引用符を外す", () => {
  assert.deepEqual(splitSegments(`a "b c" && d 'e;f' | g`), [["a", "b c"], ["d", "e;f"], ["g"]]);
  assert.deepEqual(splitSegments("x\ny; z"), [["x"], ["y"], ["z"]]);
});

test("Worker の直接デプロイは止める", () => {
  for (const cmd of [
    "vp exec cf deploy --mode production",
    "cd agent && vp exec cf deploy",
    "CLOUDFLARE_API_TOKEN=x pnpm exec cf deploy --prebuilt",
    "npx wrangler deploy",
    "cf previews deploy --mode staging",
    "vp run deploy:agent:production",
    "vp run @presentation-2026/agent#deploy:staging",
    "pnpm run deploy:agent:preview",
    "npm run deploy:production",
    "timeout 600 vp exec cf deploy",
  ]) {
    assert.equal(verdict(cmd), "deny", cmd);
  }
});

test("dry-run・チェック・ただの文字列は通す", () => {
  for (const cmd of [
    "vp exec cf deploy --dry-run --prebuilt --mode production",
    "vp exec cf deploy --help",
    "vp exec cf workers secrets update --help",
    "vp run deploy:agent:production:dry",
    "vp run deploy:agent:check",
    "node tools/agent-deploy.mjs check --mode production",
    'grep -rn "cf deploy" README.md',
    "git log --grep deploy",
    "vp exec cf workers secrets list --worker gh-aw-generative-agent",
    "vp run aw:compile",
    "gh aw compile .github/workflows/agent.md --strict",
    "git push -u origin claude/feature",
    "git commit -m 'deploy docs'",
  ]) {
    assert.equal(verdict(cmd, { currentBranch: "claude/feature" }), "pass", cmd);
  }
});

test("正規のデプロイ・マージ・手動起動は人に聞く", () => {
  for (const cmd of [
    "node tools/agent-deploy.mjs deploy --mode production --confirm gh-aw-generative-agent",
    "node /repo/tools/agent-deploy.mjs deploy",
    "gh pr merge 12 --squash",
    "gh api -X PUT repos/o/r/pulls/12/merge",
    "gh workflow run agent.lock.yml",
    "gh api -X POST repos/o/r/actions/workflows/agent.lock.yml/dispatches",
    "gh run rerun 123",
    "vp exec cf rollback",
    "git push --force-with-lease origin claude/feature",
  ]) {
    assert.equal(verdict(cmd, { currentBranch: "claude/feature" }), "ask", cmd);
  }
});

test("main/staging への push は止める", () => {
  for (const [cmd, branch] of [
    ["git push origin main", "claude/feature"],
    ["git push origin HEAD:main", "claude/feature"],
    ["git push origin +feature:refs/heads/staging", "claude/feature"],
    ["git push", "main"],
    ["git push origin", "staging"],
    ["git push origin HEAD", "main"],
    ["git push --all origin", "claude/feature"],
  ]) {
    assert.equal(verdict(cmd, { currentBranch: branch }), "deny", cmd);
  }
});

test("--no-verify と secret の書き換えは止める", () => {
  assert.equal(verdict("git commit --no-verify -m x"), "deny");
  assert.equal(verdict("git push --no-verify origin claude/feature"), "deny");
  assert.equal(verdict("vp exec cf workers secrets update GITHUB_TOKEN"), "deny");
  assert.equal(verdict("npx wrangler secret put GITHUB_TOKEN"), "deny");
});

test("コマンドに入った秘密情報は止める", () => {
  assert.equal(verdict(`curl -H "Authorization: Bearer ghp_${"a".repeat(36)}" x`), "deny");
  assert.equal(verdict(`export ANTHROPIC_API_KEY=sk-ant-api03-${"b".repeat(40)}`), "deny");
  assert.equal(verdict('grep -rn "sk-ant-" src'), "pass");
});

test("lock ファイルは手で書かせない", () => {
  const lock = "/repo/.github/workflows/agent.lock.yml";
  assert.equal(decide({ tool_name: "Edit", tool_input: { file_path: lock } })?.decision, "deny");
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: lock } })?.decision, "deny");
  assert.equal(
    decide({ tool_name: "Edit", tool_input: { file_path: "/repo/.github/workflows/agent.md" } }),
    null,
  );
  assert.equal(verdict("echo x > .github/workflows/agent.lock.yml"), "deny");
  assert.equal(verdict("sed -i s/a/b/ .github/workflows/agent.lock.yml"), "deny");
  assert.equal(verdict("cp /tmp/x .github/workflows/agent.lock.yml"), "deny");
  assert.equal(verdict("echo x | tee .github/workflows/agent.lock.yml"), "deny");
  assert.equal(verdict("cp .github/workflows/agent.lock.yml /tmp/lock.bak"), "pass");
  assert.equal(verdict("git diff .github/workflows/agent.lock.yml > /tmp/d.patch"), "pass");
  assert.equal(verdict("cat .github/workflows/agent.lock.yml"), "pass");
  assert.equal(verdict("sed -n 1,5p .github/workflows/agent.lock.yml"), "pass");
});

test("deny は ask より優先する", () => {
  assert.equal(verdict("gh pr merge 1 && vp exec cf deploy"), "deny");
});

test("ヒアドキュメントの本文はコマンドとして読まない（シェルに渡すときだけ読む）", () => {
  const commit =
    "git commit -F - <<'EOF'\nvp exec cf deploy --mode production\ngit push origin main\nEOF\n";
  assert.equal(verdict(commit, { currentBranch: "claude/feature" }), "pass");
  assert.equal(verdict("cat <<-END > notes.md\n\tcf deploy\n\tEND\necho ok"), "pass");
  assert.equal(verdict("bash <<EOF\nvp exec cf deploy\nEOF"), "deny");
  assert.equal(verdict("cat <<EOF\nx\nEOF\nvp exec cf deploy"), "deny");
  assert.equal(verdict("grep -c x <<< 'cf deploy'"), "pass");
});

test("cat <<EOF | sh の本文はコマンドとして読む", () => {
  assert.equal(verdict("cat <<EOF | sh\nvp exec cf deploy\nEOF"), "deny");
});

test("秘密情報のファイルは読ませない。agent-deploy にパスを渡すのは通す", () => {
  const read = (file_path) => decide({ tool_name: "Read", tool_input: { file_path } })?.decision;
  assert.equal(read("/home/me/.config/agent/secrets.production.env"), "deny");
  assert.equal(read("/repo/agent/.dev.vars"), "deny");
  assert.equal(read("/repo/agent/src/worker/secrets.ts"), undefined);
  assert.equal(read("/repo/agent/.env.production"), undefined);
  assert.equal(verdict("cat ~/agent/secrets.production.env"), "deny");
  assert.equal(verdict("node -e 'x' < agent/.dev.vars"), "deny");
  assert.equal(verdict("grep TOKEN agent/.dev.vars.staging"), "deny");
  assert.equal(
    verdict(
      "node tools/agent-deploy.mjs deploy --confirm gh-aw-generative-agent --secrets-file ~/s/secrets.production.env",
    ),
    "ask",
  );
  assert.equal(verdict("ls -la ~/s/secrets.production.env"), "pass");
});

test("alchemy: plan は通し、deploy は聞き、destroy は止める", () => {
  assert.equal(verdict("cd infra && vp exec alchemy plan --stage live"), "pass");
  assert.equal(verdict("vp run @presentation-2026/infra#plan"), "pass");
  assert.equal(verdict("cd infra && vp exec alchemy deploy --stage live --adopt"), "ask");
  assert.equal(verdict("infra/node_modules/.bin/alchemy deploy"), "ask");
  assert.equal(verdict("vp exec alchemy destroy --stage live"), "deny");
  assert.equal(verdict("npx alchemy nuke"), "deny");
  assert.equal(verdict("vp exec alchemy deploy --help"), "pass");
  assert.equal(verdict("vp run @presentation-2026/infra#apply"), "ask");
  assert.equal(verdict("cd infra && pnpm run apply"), "ask");
});
