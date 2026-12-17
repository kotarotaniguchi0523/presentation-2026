---
name: agent-deploy
description: Ship the Generative Slide Agent (agent/ Worker + .github/workflows/agent.lock.yml) to staging or production in one guarded pass — preflight, merge, deploy, smoke check. Use whenever the user asks to deploy, release, ship, publish or update the agent / Worker / workflow, asks whether it is ready to deploy, or asks to set up the deploy. Not for the slide deck (slides/), which GitHub Pages publishes.
---

# agent-deploy

The agent is two halves that must move together:

- the **Worker** (Cloudflare), which dispatches the workflow, and
- the **workflow** (`agent.lock.yml`), which GitHub runs from the `main` branch (`staging` for staging).

The one rule: **the Worker is built from the exact commit the workflow ref points at.** So the order is always _merge first, then deploy that merged commit_. `tools/agent-deploy.mjs` enforces it, and it is the only sanctioned way to put code on a live Worker.

`.claude/settings.json` runs `tools/claude-guard.mjs` before every Bash and file edit. It blocks or asks about the following:

- a direct `cf deploy`;
- `deploy:*` scripts;
- secret writes;
- a push to `main` or `staging`;
- `--no-verify`;
- hand edits to the lock;
- tokens on a command line;
- PR merges;
- manual workflow runs;
- the real deploy.

It also blocks reading secret files (`secrets*.env`, `.dev.vars`). It is an accident guard on command strings, not a security boundary. Never route around it: no `bash -c`, variables or other spellings. A block means the step belongs to the user, or to this skill's script.

## 1. Preflight on the working branch

```bash
node tools/agent-deploy.mjs check            # --mode staging for staging
```

It prints one line per item: ✓ ok, ✗ blocks, ⚠ could not verify, … waiting for the merge. It checks:

- the tree is clean;
- the lock matches `agent.md` (it recompiles with `gh aw compile --strict`);
- the Worker variables are filled and agree with `origin` and the GitHub repo id;
- `vp check`, knip, the agent tests, the mode's build and the deploy dry-run all pass;
- the values baked into the build output (`worker.config.json`) match the ones you passed;
- no agent run is active;
- the `OIDC_AUDIENCE` Actions variable equals the Worker's;
- the `GEMINI_API_KEY` Actions secret exists (Pi and the threat detector both use it);
- the `GITHUB_TOKEN` Worker secret exists.

Fix what you can. A stale lock means: commit the recompiled lock. A failing test means: fix it, commit and push your branch. Then run `check` again.

What only the user can do, hand to the user as a short list:

- **Worker variables.** These are `GITHUB_CENTRAL_REPO_ID`, `GITHUB_CENTRAL_OWNER`, `GITHUB_CENTRAL_REPO`, `ALLOWED_TARGET_REPOS`, `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`.
  - They go in `agent/.env.production` (`agent/.env.staging` for staging; git ignores `.env.*`), or in the environment.
  - They are not secrets. If the user gives you the values, you may write that file.
  - **Deploying with them empty overwrites the dashboard values with empty strings.** That is why the script refuses.
  - Optional: `AGENT_URL` (the Worker's `https://….workers.dev` or custom domain) in the same file. Without it the smoke check uses the URL `cf deploy` prints, or is skipped.
- **Actions variable `OIDC_AUDIENCE`.** The relay and the session restore request their OIDC token with it, and the Worker rejects any other audience. `check` prints the value the build will use; the user registers exactly that under Settings → Secrets and variables → Actions → Variables. It is one variable for the repository, so staging (`…-staging.workers.dev`) and production cannot both match it — tell the user if they ask for staging.
- **GitHub settings as code.** `infra/` declares the repository settings, the `main`/`staging` ruleset, the `github-settings` environment and the `OIDC_AUDIENCE` Actions variable with Alchemy v2. `.github/workflows/github-settings.yml` applies them on every push to `main` once the `ALCHEMY_GITHUB_TOKEN` environment secret exists; until then it skips. The very first apply is the user's, by hand, after the merge (`infra/README.md` lists the steps): `vp run @presentation-2026/infra#plan`, then `#apply`. The guard asks before `apply` / `alchemy deploy` and blocks `alchemy destroy`; ask in chat before running either yourself. Secrets stay out of it.
- **Secrets.** `GITHUB_TOKEN` on the Worker, `GEMINI_API_KEY` in Actions, and the optional `GEMINI_API_KEY` on the Worker (quick edit). The two Gemini keys are separate settings; `ANTHROPIC_API_KEY` is no longer used and can be removed from Actions once the Pi workflow is live.
  - The user sets these in the dashboard, or by running `vp exec cf workers secrets update …` themselves.
  - Never ask for a secret in chat, and never put one on a command line.
- **Manual items.** The script prints these at the end every time; it cannot check them. Pass them on as they are.
- **No `staging` branch.** If the branch does not exist yet, ask the user before creating it.

## 2. Merge

Do this once `check` has no ✗ and only "… waiting for the merge" remains.

1. Push the branch.
2. **Ask the user before opening a PR**; this is outward-facing. Then open it against `main` (or `staging`).
3. Wait for CI (`Lint & Verify`) to go green.
4. Merge only on the user's explicit go. **Ask in chat first** ("CI は緑です。main にマージしてよいですか？") and wait for a yes in their own words. The guard's approval prompt is a second gate, not the first.

Once merged, the new workflow is live. Until the Worker follows, a new run can fail. Tell the user not to start runs between the merge and step 3.

If Workers Builds is connected to this branch, the merge also deploys the Worker, using the variables set in the Workers Builds build settings. Step 3 still runs: it re-deploys the same commit with the checked variables, and its smoke check is what tells you the result.

## 3. Deploy the merged commit

```bash
git checkout main && git pull --ff-only
node tools/agent-deploy.mjs check
node tools/agent-deploy.mjs deploy --mode production --confirm gh-aw-generative-agent
```

`deploy` behaves as follows:

1. It runs every check again and stops at any ✗ or "…".
2. It insists on `--confirm <worker name>`.
3. It uploads the build that `check` just made (`--prebuilt`), tagged with the commit.
4. It probes `/api/health`.

You type `--confirm` yourself, so it proves nothing about the user's intent. **Before running `deploy`, ask in chat** — name the worker, the commit and the ⚠ lines — and run it only after an explicit yes. The guard then asks once more; don't pre-approve it for them.

**First deploy.** `GITHUB_TOKEN` is declared with `bindings.secret()`, so `cf deploy` refuses a Worker that lacks it, and before the first deploy there is no Worker to set it on. So the first deploy carries it:

1. The user writes `GITHUB_TOKEN=…` into a file **outside the repository**, e.g. `~/.config/gh-aw-agent/secrets.production.env`. They tell you only the path.
2. `deploy … --secrets-file <that path>`. The script checks that the file exists and that git cannot pick it up, then hands the path to `cf deploy --secrets-file`; it never reads the file. Don't read it either — the guard blocks `Read`, `cat` and the like on `secrets*.env` and `.dev.vars`.
3. Run `check` again and see ✓ for `GITHUB_TOKEN` before you report it as working.

Later deploys need no file: the secret stays on the Worker. `GEMINI_API_KEY` is not declared, so the file does not carry it; the user sets it on the Worker afterwards. None of this has been tried against a real account yet — say so if it misbehaves.

The health probe proves the Worker is reachable, nothing more. If Access redirects it, say so; don't call it a success.

## 4. Report

Tell the user, in their language:

- **what is live:** the commit, and each half (Worker, workflow);
- **what the script could not verify:** the ⚠ lines and the manual items;
- **the end-to-end check, which only they can run:** start two runs in a row in the same conversation, and confirm the second one resumes the first.

If something fails after the merge, don't improvise a fix on `main`. Describe it, and offer one of two ways forward:

- a fix PR, which goes through this same flow;
- `vp exec cf rollback` for the Worker. The guard asks before running it.
