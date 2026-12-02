---
name: Generative Slide Agent
description: Interactive GitHub-native Generative Agent that streams suraido.js slides via ingenui ui+jsx blocks with durable session continuation.
on:
  workflow_dispatch:
    inputs:
      issue_number:
        description: Central repository Issue number identifying the conversation
        required: true
        type: string
      target_repos:
        description: Comma-separated allowlisted repositories to inspect (read-only)
        required: false
        default: ""
        type: string
      worker_ws_url:
        description: Authenticated Cloudflare Worker WebSocket endpoint for the host relay
        required: false
        default: ""
        type: string

permissions:
  contents: read
  issues: read
  pull-requests: read
  id-token: write

imports:
  - shared/claude-interactive.md

engine:
  id: claude-interactive
  model: anthropic/claude-sonnet-4
  durable:
    retention-days: 90

timeout-minutes: 15
max-turns: 40

sandbox:
  agent:
    mounts:
      - "/tmp/gh-aw/relay:/tmp/gh-aw/relay:rw"

tools:
  github:
    toolsets: [repos, issues, pull_requests]

safe-outputs:
  add-comment:
    max: 3

# The runner bridge is built and cached here, never in the agent job: the agent job's cache token is
# read-only, and a cache saved there after Claude had the workspace could hand a modified relay
# (which runs outside the sandbox and mints OIDC tokens) to the next run. `needs: []` runs this
# alongside activation instead of after it.
jobs:
  runner_bundle:
    needs: []
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    outputs:
      key: ${{ steps.key.outputs.key }}
    steps:
      - name: Checkout runner bridge sources
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Compute runner bridge cache key
        id: key
        env:
          KEY: agent-runner-v1-${{ runner.os }}-${{ hashFiles('agent/runner/**', 'agent/src/protocol.ts', 'agent/src/slides/fence-splitter.ts', 'agent/src/slides/schema.ts', 'agent/vite.config.ts', 'agent/tsconfig.json', 'agent/package.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml') }}
        run: echo "key=${KEY}" >> "$GITHUB_OUTPUT"
      - name: Restore built runner bridge
        id: cache
        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: agent/dist/runner
          key: ${{ steps.key.outputs.key }}
      - name: Setup Vite+ and install dependencies
        if: steps.cache.outputs.cache-hit != 'true'
        uses: voidzero-dev/setup-vp@0072dab61af1caed438a55cb90c8d6dc0dfa09ce # v1.22.0
        with:
          node-version: "24.22.1"
          cache: true
      - name: Build runner bridge with Vite+ (vp pack)
        if: steps.cache.outputs.cache-hit != 'true'
        run: vp run build:runner

steps:
  - name: Restore built runner bridge
    id: runner-bundle
    uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
    with:
      path: agent/dist/runner
      key: ${{ needs.runner_bundle.outputs.key }}
  # Only when the bundle job's save did not land; this job cannot save it.
  - name: Setup Vite+ and install dependencies
    if: steps.runner-bundle.outputs.cache-hit != 'true'
    uses: voidzero-dev/setup-vp@0072dab61af1caed438a55cb90c8d6dc0dfa09ce # v1.22.0
    with:
      node-version: "24.22.1"
      cache: true
  - name: Build runner bridge with Vite+ (vp pack)
    if: steps.runner-bundle.outputs.cache-hit != 'true'
    run: vp run build:runner

pre-agent-steps:
  - name: Start trusted host OIDC relay (outside AWF sandbox)
    if: ${{ inputs.worker_ws_url != '' }}
    env:
      WORKER_WS_URL: ${{ inputs.worker_ws_url }}
      OIDC_AUDIENCE: ${{ vars.OIDC_AUDIENCE }}
      GH_AW_RELAY_SOCKET: /tmp/gh-aw/relay/ipc.sock
    run: |
      mkdir -p /tmp/gh-aw/relay
      chmod 755 /tmp/gh-aw/relay
      nohup node agent/dist/runner/relay-cli.mjs > "${RUNNER_TEMP}/relay.log" 2>&1 &
      echo $! > "${RUNNER_TEMP}/relay.pid"
      for _ in $(seq 1 30); do
        if [ -S "${GH_AW_RELAY_SOCKET}" ]; then
          break
        fi
        sleep 0.2
      done

post-steps:
  - name: Flush and stop trusted host relay
    if: always()
    run: |
      if [ -f "${RUNNER_TEMP}/relay.pid" ]; then
        PID="$(cat "${RUNNER_TEMP}/relay.pid")"
        kill -TERM "${PID}" 2>/dev/null || true
        for _ in $(seq 1 25); do
          if ! kill -0 "${PID}" 2>/dev/null; then
            break
          fi
          sleep 0.2
        done
      fi
  - name: Upload slide JSX fallback artifact
    if: always()
    uses: actions/upload-artifact@v7
    with:
      name: slide-source-run-${{ github.run_id }}
      path: /tmp/gh-aw/agent/durable-sessions/slide-output/slides.jsx
      retention-days: 30
      if-no-files-found: ignore
---

# Generative Slide Agent Task

You are running in the central control repository for conversation Issue #${{ inputs.issue_number }}.

Allowed read-only target repositories for this conversation: `${{ inputs.target_repos }}`

Follow `agent/skills/slide-authoring/SKILL.md` strictly:

- Stream a concise explanation plus a single `ui+jsx` fenced block containing `<Deck>` and `<Slide>` elements.
- Use only the declared slide component catalog; never emit raw HTML or scripts.
- Respect read-only repository boundaries; use Safe Outputs only for summary comments when needed.

## User Instruction

The user's instruction is not part of this workflow. It arrives through the live session and follows below; later instructions arrive the same way.
