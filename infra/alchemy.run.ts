// GitHub settings for this repository, managed with Alchemy v2.
//
//   vp run @presentation-2026/infra#plan                    show what would change (read-only)
//   cd infra && vp exec alchemy deploy --stage live --adopt   first time: take over what exists
//   cd infra && vp exec alchemy deploy --stage live           afterwards
//
// The token comes from `gh auth token` (or GITHUB_TOKEN). State lives in infra/.alchemy, which git
// ignores: the repository is public. If it is lost, deploy with --adopt again; the repository and
// the ruleset are found by name, not duplicated.
//
// Secrets are not declared here. The user sets them in GitHub; see agent/README.md.

import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { OWNER, protectedBranches, REPOSITORY, repository, variables } from "./github.ts";

export default Alchemy.Stack(
  "presentation-2026-github",
  {
    providers: GitHub.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const repo = yield* GitHub.Repository("repository", repository);

    yield* GitHub.Ruleset("protected-branches", protectedBranches);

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
