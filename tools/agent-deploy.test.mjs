// node --test tools/
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  blocking,
  builtVarProblems,
  deployedUrl,
  lockMetadata,
  parseEnvFile,
  parseRemote,
  REQUIRED_VARS,
  varProblems,
} from "./agent-deploy.mjs";

const full = {
  GITHUB_CENTRAL_REPO_ID: "123456",
  GITHUB_CENTRAL_OWNER: "octo",
  GITHUB_CENTRAL_REPO: "deck",
  ALLOWED_TARGET_REPOS: "octo/deck",
  CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
  CF_ACCESS_AUD: "aud",
};

test("parseEnvFile は export・コメント・引用符を扱う", () => {
  assert.deepEqual(
    parseEnvFile(`# c\nexport A=1\nB = "two words"\nC='x # y'\nD=v # trailing\n\nbad line`),
    { A: "1", B: "two words", C: "x # y", D: "v" },
  );
});

test("parseRemote は https・ssh・プロキシの URL を読む", () => {
  assert.deepEqual(parseRemote("https://github.com/octo/deck.git"), {
    owner: "octo",
    repo: "deck",
  });
  assert.deepEqual(parseRemote("git@github.com:octo/deck.git"), { owner: "octo", repo: "deck" });
  assert.deepEqual(parseRemote("http://proxy@127.0.0.1:1234/git/octo/deck"), {
    owner: "octo",
    repo: "deck",
  });
  assert.equal(parseRemote("nonsense"), null);
});

test("varProblems: 全部入っていれば問題なし", () => {
  assert.deepEqual(varProblems(full, { owner: "Octo", repo: "deck" }), []);
});

test("varProblems: 空の変数を一つずつ挙げる", () => {
  for (const name of REQUIRED_VARS) {
    const problems = varProblems({ ...full, [name]: "  " }, null);
    assert.ok(problems.includes(`${name} が空`), name);
  }
});

test("varProblems: origin との食い違い・形の誤り", () => {
  assert.match(varProblems(full, { owner: "other", repo: "deck" }).join(), /origin/);
  assert.match(varProblems({ ...full, GITHUB_CENTRAL_REPO_ID: "octo/deck" }, null).join(), /数字/);
  assert.match(
    varProblems({ ...full, CF_ACCESS_TEAM_DOMAIN: "example.com" }, null).join(),
    /cloudflareaccess/,
  );
  assert.deepEqual(
    varProblems({ ...full, CF_ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com/" }, null),
    [],
  );
});

test("lockMetadata は 1 行目の JSON を読む", () => {
  assert.deepEqual(
    lockMetadata('# gh-aw-metadata: {"compiler_version":"v1.4.1","strict":true}\nname: x'),
    {
      compiler_version: "v1.4.1",
      strict: true,
    },
  );
  assert.equal(lockMetadata("name: x"), null);
  assert.equal(lockMetadata("# gh-aw-metadata: {broken\n"), null);
});

test("blocking: check はマージ待ちを止めず、deploy は止める", () => {
  const results = [{ status: "ok" }, { status: "warn" }, { status: "pending" }];
  assert.equal(blocking(results, { forDeploy: false }).length, 0);
  assert.equal(blocking(results, { forDeploy: true }).length, 1);
  assert.equal(blocking([{ status: "fail" }], { forDeploy: false }).length, 1);
});

test("builtVarProblems: ビルドに焼かれた値が渡した値と同じか", () => {
  const config = {
    env: {
      ...Object.fromEntries(Object.entries(full).map(([k, v]) => [k, { type: "text", value: v }])),
      GITHUB_TOKEN: { type: "secret" },
    },
  };
  assert.deepEqual(builtVarProblems(config, full), []);
  const stale = { ...config, env: { ...config.env, CF_ACCESS_AUD: { type: "text", value: "" } } };
  assert.deepEqual(builtVarProblems(stale, full), ["CF_ACCESS_AUD がビルドと食い違う"]);
  const { ALLOWED_TARGET_REPOS: _, ...missing } = config.env;
  assert.deepEqual(builtVarProblems({ env: missing }, full), [
    "ALLOWED_TARGET_REPOS がビルドに無い",
  ]);
});

test("deployedUrl は出力から workers.dev の URL を拾う", () => {
  assert.equal(
    deployedUrl("Uploaded\n  https://gh-aw-generative-agent.me.workers.dev\nDone"),
    "https://gh-aw-generative-agent.me.workers.dev",
  );
  assert.equal(deployedUrl("no url"), null);
});
