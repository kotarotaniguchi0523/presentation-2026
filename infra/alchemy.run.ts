// GitHub settings for this repository, managed with Alchemy v2.
//
// CI applies them: .github/workflows/github-settings.yml runs `plan` then `deploy` on every push to
// main that touches them. By hand (the first time, before the CI token exists):
//
//   vp run @presentation-2026/infra#plan      show what would change (read-only)
//   vp run @presentation-2026/infra#apply     apply it (Claude Code's guard asks first)
//
// The token comes from GITHUB_ACCESS_TOKEN / GITHUB_TOKEN, or `gh auth token` locally.
//
// No state is kept. GitHub is the record of what exists: each run reads the live repository,
// ruleset, environment and variables by name and converges them to what is declared here. So a run
// on a fresh CI runner and one on a laptop agree, and there is no state store to host or lose. The
// price: removing or renaming a declaration does not delete the old one on GitHub. Delete it there.
//
// Secrets are not declared here. The user sets them in GitHub; see agent/README.md.

import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Effect from "effect/Effect";
import {
  deployEnvironment,
  OWNER,
  protectedBranches,
  REPOSITORY,
  repository,
  variables,
} from "./github.ts";

export default Alchemy.Stack(
  "presentation-2026-github",
  {
    providers: GitHub.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function* () {
    const repo = yield* GitHub.Repository("repository", repository);

    // Without state, the ruleset GitHub already has is always "someone else's": take it over by name
    // rather than fail, or create a second one.
    yield* GitHub.Ruleset("protected-branches", protectedBranches).pipe(adopt(true));

    yield* GitHub.Environment("deploy-environment", deployEnvironment);

    for (const [name, value] of Object.entries(variables)) {
      yield* GitHub.Variable(`variable-${name}`, {
        owner: OWNER,
        repository: REPOSITORY,
        name,
        value,
      });
    }

    return { url: repo.htmlUrl };
  }),
);
