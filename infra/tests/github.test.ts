import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { parse } from "yaml";
import { defaultOidcAudience } from "../../agent/targets.ts";
import { protectedBranches, REQUIRED_CHECKS, repository, variables } from "../github.ts";

const workflow = (name: string) =>
  parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")) as {
    on: Record<string, unknown> | null;
    jobs: Record<string, { name?: string }>;
  };

describe("protected branches", () => {
  test("every required check is a job of Lint & Verify, reported by its job id", () => {
    const lint = workflow("lint.yml");
    for (const check of REQUIRED_CHECKS) {
      expect(lint.jobs[check], check).toBeDefined();
      // A job with `name:` reports under that name, and the check would never be satisfied.
      expect(lint.jobs[check]?.name, check).toBeUndefined();
    }
  });

  test("Lint & Verify runs on every pull request, so a required check never waits forever", () => {
    const on = workflow("lint.yml").on ?? {};
    expect(on).toHaveProperty("pull_request");
    const pr = on.pull_request as { paths?: unknown; branches?: unknown } | null;
    expect(pr?.paths).toBeUndefined();
    expect(pr?.branches).toBeUndefined();
  });

  test("a sole owner can still merge: no approvals required, pull-request bypass for admin", () => {
    expect(protectedBranches.pullRequest.requiredApprovingReviewCount).toBe(0);
    expect(protectedBranches.bypassActors).toEqual([
      { actorType: "RepositoryRole", actorId: 5, bypassMode: "pull_request" },
    ]);
  });

  test("it covers the refs the Worker dispatches workflows from", () => {
    expect(protectedBranches.conditions.include).toEqual(["refs/heads/main", "refs/heads/staging"]);
    expect(repository.defaultBranch).toBe("main");
  });
});

test("OIDC_AUDIENCE is the production Worker's default audience", () => {
  if (process.env.OIDC_AUDIENCE) return;
  expect(variables.OIDC_AUDIENCE).toBe(defaultOidcAudience("production"));
});
