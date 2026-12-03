// The repository's GitHub settings as data. alchemy.run.ts turns them into resources; the test
// checks them against the workflows they depend on. Nothing here talks to GitHub.

import type { EnvironmentProps, RepositoryProps, RulesetProps } from "@alchemy.run/github";
import { defaultOidcAudience } from "../agent/targets.ts";

export const OWNER = "kotarotaniguchi0523";
export const REPOSITORY = "presentation-2026";

/**
 * Repository settings, mirrored from what GitHub has today so adopting changes nothing. A setting
 * left out here is not sent, so GitHub keeps whatever it has (description, homepage, topics).
 */
export const repository = {
  owner: OWNER,
  name: REPOSITORY,
  visibility: "public",
  defaultBranch: "main",
  hasIssues: true,
  hasProjects: true,
  hasWiki: true,
  hasDiscussions: false,
  allowSquashMerge: true,
  allowMergeCommit: true,
  allowRebaseMerge: true,
  allowAutoMerge: false,
  deleteBranchOnMerge: false,
} satisfies RepositoryProps;

/** GitHub Actions' app id. Pinning checks to it stops any other app from reporting them green. */
const GITHUB_ACTIONS_APP_ID = 15368;

/** Jobs of .github/workflows/lint.yml ("Lint & Verify") that must pass before a merge. */
export const REQUIRED_CHECKS = ["jactionlint", "betterleaks", "vite-plus-check"] as const;

/** Repository role id GitHub uses for admin, the role the owner holds. */
const ADMIN_ROLE = 5;

/**
 * main is what the Worker dispatches the production workflow from, staging the staging one, so a
 * commit lands on either only through a pull request with green checks. The owner may merge a
 * pull request past red checks in an emergency (bypass through pull requests only); nobody can
 * push directly, force-push or delete the branch.
 */
export const protectedBranches = {
  owner: OWNER,
  repository: REPOSITORY,
  name: "main and staging",
  enforcement: "active",
  target: "branch",
  conditions: { include: ["refs/heads/main", "refs/heads/staging"] },
  bypassActors: [{ actorType: "RepositoryRole", actorId: ADMIN_ROLE, bypassMode: "pull_request" }],
  pullRequest: {
    // A sole owner cannot approve their own pull request; anything above 0 locks the repo.
    requiredApprovingReviewCount: 0,
    dismissStaleReviewsOnPush: false,
    requireCodeOwnerReview: false,
    requireLastPushApproval: false,
    requiredReviewThreadResolution: false,
  },
  requiredStatusChecks: {
    checks: REQUIRED_CHECKS.map((context) => ({
      context,
      integrationId: GITHUB_ACTIONS_APP_ID,
    })),
    strictRequiredStatusChecksPolicy: false,
  },
  nonFastForward: true,
  deletion: true,
} satisfies RulesetProps;

/**
 * The environment the GitHub settings workflow (.github/workflows/github-settings.yml) deploys from.
 * Its secret ALCHEMY_GITHUB_TOKEN can edit rulesets and settings, so only main may use it: a
 * workflow on any other branch, a claude/* one included, never sees the token.
 */
export const DEPLOY_ENVIRONMENT = "github-settings";
export const DEPLOY_TOKEN_SECRET = "ALCHEMY_GITHUB_TOKEN";

export const deployEnvironment = {
  owner: OWNER,
  repository: REPOSITORY,
  name: DEPLOY_ENVIRONMENT,
  deploymentBranchPolicy: { customBranchPolicies: ["main"] },
} satisfies EnvironmentProps;

/**
 * Actions variables. OIDC_AUDIENCE must equal the production Worker's: the relay and the session
 * restore request their GitHub OIDC token for it and the Worker rejects any other audience. One
 * repository variable cannot match the staging Worker as well.
 */
export const variables = {
  OIDC_AUDIENCE: process.env.OIDC_AUDIENCE ?? defaultOidcAudience("production"),
};
