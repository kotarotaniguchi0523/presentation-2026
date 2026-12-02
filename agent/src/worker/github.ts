import type { RunRef } from "../protocol";

interface ConversationIssueSummary {
  issueNumber: number;
  title: string;
  htmlUrl: string;
  state: "open" | "closed";
  updatedAt: string;
}

interface WorkflowRunInfo {
  runId: number;
  attempt: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
}

interface SavedArtifactResult {
  supported: boolean;
  artifactId: string | null;
  htmlUrl: string | null;
  fallbackRequired: boolean;
}

interface RunArtifactSummary {
  id: string;
  name: string;
  expired: boolean;
  archiveDownloadUrl: string;
}

export interface GitHubClient {
  listConversationIssues(): Promise<ConversationIssueSummary[]>;
  createConversationIssue(params: {
    title: string;
    targetRepos: string[];
  }): Promise<ConversationIssueSummary>;
  /**
   * Start the workflow for a conversation. The user's instruction is deliberately not an input:
   * workflow_dispatch inputs are printed in the public run log. The run reads it from the
   * Durable Object through the authenticated relay once it connects.
   */
  dispatchWorkflow(params: {
    issueNumber: number;
    targetRepos: string[];
    continuationRunId?: number;
    workerWsUrl: string;
  }): Promise<RunRef>;
  getWorkflowRun(runId: number): Promise<WorkflowRunInfo>;
  cancelWorkflowRun(runId: number): Promise<void>;
  saveIssueArtifact(params: {
    issueNumber: number;
    name: string;
    type: "embedded_html" | "generic";
    body: string;
  }): Promise<SavedArtifactResult>;
  listRunArtifacts(runId: number): Promise<RunArtifactSummary[]>;
}

export interface GitHubClientConfig {
  token: string;
  owner: string;
  repo: string;
  repositoryId: string;
  workflowFile: string;
  workflowRef: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

const CONVERSATION_LABEL = "generative-agent";

export function buildAwContextPayload(params: {
  issueNumber: number;
  continuationRunId?: number;
}): string {
  // Verified against gh-aw v1.4.1 (`actions/setup/js/durable_artifact.cjs:76-112`):
  // - Always pass an explicit `aw_context` object so gh-aw NEVER auto-restores an unrelated run.
  // - Include `continuation_run_id` ONLY when continuing an existing conversation's checkpoint.
  if (params.continuationRunId !== undefined) {
    return JSON.stringify({
      caller: "gh-aw-generative-agent",
      conversation_issue: params.issueNumber,
      continuation_run_id: params.continuationRunId,
    });
  }
  return JSON.stringify({
    caller: "gh-aw-generative-agent",
    conversation_issue: params.issueNumber,
  });
}

export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  const apiBase = (config.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchFn = config.fetchFn ?? fetch;

  async function ghFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${config.token}`);
    headers.set("Accept", "application/vnd.github+json");
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    headers.set("User-Agent", "gh-aw-generative-agent");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return fetchFn(`${apiBase}${path}`, { ...init, headers });
  }

  return {
    async listConversationIssues(): Promise<ConversationIssueSummary[]> {
      const res = await ghFetch(
        `/repos/${config.owner}/${config.repo}/issues?labels=${encodeURIComponent(CONVERSATION_LABEL)}&state=open&per_page=50&sort=updated&direction=desc`,
      );
      if (!res.ok) {
        throw new Error(`GitHub list issues failed (${res.status})`);
      }
      const raw = (await res.json()) as Array<{
        number: number;
        title: string;
        html_url: string;
        state: "open" | "closed";
        updated_at: string;
        pull_request?: unknown;
      }>;
      return raw
        .filter((item) => !item.pull_request)
        .map((item) => ({
          issueNumber: item.number,
          title: item.title,
          htmlUrl: item.html_url,
          state: item.state,
          updatedAt: item.updated_at,
        }));
    },

    async createConversationIssue(params): Promise<ConversationIssueSummary> {
      const bodyLines = [
        "Generative Agent conversation thread.",
        "",
        `- Allowed target repositories: ${params.targetRepos.length > 0 ? params.targetRepos.join(", ") : "(none)"}`,
        "- Artifacts and checkpoints for this conversation are linked to this issue.",
      ];
      const res = await ghFetch(`/repos/${config.owner}/${config.repo}/issues`, {
        method: "POST",
        body: JSON.stringify({
          title: params.title.slice(0, 200) || "Slide Session",
          body: bodyLines.join("\n"),
          labels: [CONVERSATION_LABEL],
        }),
      });
      if (!res.ok) {
        throw new Error(`GitHub create issue failed (${res.status})`);
      }
      const created = (await res.json()) as {
        number: number;
        title: string;
        html_url: string;
        state: "open" | "closed";
        updated_at: string;
      };
      return {
        issueNumber: created.number,
        title: created.title,
        htmlUrl: created.html_url,
        state: created.state,
        updatedAt: created.updated_at,
      };
    },

    async dispatchWorkflow(params): Promise<RunRef> {
      const dispatchedAt = Date.now();
      const awContext = buildAwContextPayload({
        issueNumber: params.issueNumber,
        continuationRunId: params.continuationRunId,
      });

      const res = await ghFetch(
        `/repos/${config.owner}/${config.repo}/actions/workflows/${encodeURIComponent(config.workflowFile)}/dispatches`,
        {
          method: "POST",
          body: JSON.stringify({
            ref: config.workflowRef,
            return_run_details: true,
            inputs: {
              issue_number: String(params.issueNumber),
              target_repos: params.targetRepos.join(","),
              worker_ws_url: params.workerWsUrl,
              aw_context: awContext,
            },
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`GitHub workflow dispatch failed (${res.status})`);
      }

      // GitHub returns 200 with workflow_run_id when return_run_details=true is supported
      if (res.status === 200) {
        const data = (await res.json()) as { workflow_run_id?: number };
        if (typeof data.workflow_run_id === "number" && data.workflow_run_id > 0) {
          return {
            repositoryId: config.repositoryId,
            runId: data.workflow_run_id,
            attempt: 1,
          };
        }
      }

      // Fallback: look up the newly created workflow_dispatch run by branch + created timestamp
      for (let attempt = 0; attempt < 5; attempt++) {
        const runsRes = await ghFetch(
          `/repos/${config.owner}/${config.repo}/actions/workflows/${encodeURIComponent(config.workflowFile)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(config.workflowRef)}&per_page=10`,
        );
        if (runsRes.ok) {
          const payload = (await runsRes.json()) as {
            workflow_runs?: Array<{ id: number; run_attempt?: number; created_at: string }>;
          };
          const matched = payload.workflow_runs?.find(
            (r) => Date.parse(r.created_at) >= dispatchedAt - 5000,
          );
          if (matched) {
            return {
              repositoryId: config.repositoryId,
              runId: matched.id,
              attempt: matched.run_attempt ?? 1,
            };
          }
        }
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }

      throw new Error("Dispatched workflow run ID could not be resolved from GitHub API");
    },

    async getWorkflowRun(runId: number): Promise<WorkflowRunInfo> {
      const res = await ghFetch(`/repos/${config.owner}/${config.repo}/actions/runs/${runId}`);
      if (!res.ok) {
        throw new Error(`GitHub get workflow run failed (${res.status})`);
      }
      const data = (await res.json()) as {
        id: number;
        run_attempt?: number;
        status: string;
        conclusion: string | null;
        html_url: string;
      };
      return {
        runId: data.id,
        attempt: data.run_attempt ?? 1,
        status: data.status,
        conclusion: data.conclusion,
        htmlUrl: data.html_url,
      };
    },

    async cancelWorkflowRun(runId: number): Promise<void> {
      const res = await ghFetch(
        `/repos/${config.owner}/${config.repo}/actions/runs/${runId}/cancel`,
        { method: "POST" },
      );
      // 202 Accepted, 409 Conflict (already completed) or 404 (run gone): nothing left running
      if (!res.ok && res.status !== 409 && res.status !== 404) {
        throw new Error(`GitHub cancel workflow run failed (${res.status})`);
      }
    },

    async saveIssueArtifact(params): Promise<SavedArtifactResult> {
      const res = await ghFetch(
        `/repos/${config.owner}/${config.repo}/issues/${params.issueNumber}/artifacts`,
        {
          method: "POST",
          body: JSON.stringify({
            type: params.type,
            name: params.name,
            body: params.body,
          }),
        },
      );
      if (res.status === 403 || res.status === 404) {
        return {
          supported: false,
          artifactId: null,
          htmlUrl: null,
          fallbackRequired: true,
        };
      }
      if (!res.ok) {
        throw new Error(`GitHub create issue artifact failed (${res.status})`);
      }
      const created = (await res.json()) as { id?: number | string; html_url?: string };
      return {
        supported: true,
        artifactId: created.id !== undefined ? String(created.id) : null,
        htmlUrl: created.html_url ?? null,
        fallbackRequired: false,
      };
    },

    async listRunArtifacts(runId: number): Promise<RunArtifactSummary[]> {
      const res = await ghFetch(
        `/repos/${config.owner}/${config.repo}/actions/runs/${runId}/artifacts?per_page=100`,
      );
      if (!res.ok) {
        return [];
      }
      const payload = (await res.json()) as {
        artifacts?: Array<{
          id: number;
          name: string;
          expired: boolean;
          archive_download_url: string;
        }>;
      };
      return (payload.artifacts ?? []).map((a) => ({
        id: String(a.id),
        name: a.name,
        expired: Boolean(a.expired),
        archiveDownloadUrl: a.archive_download_url,
      }));
    },
  };
}
