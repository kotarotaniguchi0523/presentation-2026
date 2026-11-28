import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AckStage } from "../protocol";
import {
  SlidePreviewFrame,
  makePreviewMessage,
  type PreviewDeckMetrics,
  type SlidePreviewFrameHandle,
} from "./SlidePreviewFrame";
import { useConversationSocket } from "./useConversationSocket";

interface ConversationListItem {
  issueNumber: number;
  title: string;
  htmlUrl: string;
  state: "open" | "closed";
  updatedAt: string;
}

interface AppConfig {
  centralRepo: string;
  allowedTargetRepos: string[];
  user: string;
}

type MobileTab = "list" | "chat" | "preview";

const ACK_LABELS: Record<AckStage, string> = {
  do_accepted: "DO受理",
  runner_accepted: "Runner受理",
  model_accepted: "Model受理",
};

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [selectedIssue, setSelectedIssue] = useState<number | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>("chat");

  const [newTitle, setNewTitle] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [selectedRepos, setSelectedRepos] = useState<string[]>([]);
  const [followUpText, setFollowUpText] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);

  const [deckMetrics, setDeckMetrics] = useState<PreviewDeckMetrics>({
    revision: 0,
    index: 0,
    step: 0,
    steps: 1,
    total: 0,
    finalized: false,
    errorCount: 0,
    errors: [],
  });

  const previewRef = useRef<SlidePreviewFrameHandle | null>(null);

  const jsxCallbacks = useMemo(
    () => ({
      onSnapshot(revision: number, text: string, finalized: boolean) {
        previewRef.current?.post(
          makePreviewMessage({ type: "jsx.snapshot", revision, text, finalized }),
        );
      },
      onReset(revision: number) {
        previewRef.current?.post(makePreviewMessage({ type: "reset", revision }));
      },
      onDelta(revision: number, text: string) {
        previewRef.current?.post(makePreviewMessage({ type: "jsx.delta", revision, text }));
      },
      onEnd(revision: number) {
        previewRef.current?.post(makePreviewMessage({ type: "end", revision }));
      },
    }),
    [],
  );

  const live = useConversationSocket(selectedIssue, jsxCallbacks);

  const refreshConversations = useCallback(async () => {
    try {
      const [cfgRes, convRes] = await Promise.all([
        fetch("/api/config"),
        fetch("/api/conversations"),
      ]);
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json().catch(() => null)) as AppConfig | null;
        if (cfg && typeof cfg.centralRepo === "string") setConfig(cfg);
      }
      if (convRes.ok) {
        const data = (await convRes.json().catch(() => null)) as {
          conversations?: ConversationListItem[];
        } | null;
        if (data && Array.isArray(data.conversations)) setConversations(data.conversations);
      }
    } catch {
      setApiError("会話一覧の更新に失敗しました（Cloudflare Access 認証を確認してください）");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [cfgRes, convRes] = await Promise.all([
          fetch("/api/config"),
          fetch("/api/conversations"),
        ]);
        if (cancelled) return;
        if (cfgRes.ok) {
          const cfg = (await cfgRes.json().catch(() => null)) as AppConfig | null;
          if (cfg && typeof cfg.centralRepo === "string") setConfig(cfg);
        }
        if (convRes.ok) {
          const data = (await convRes.json().catch(() => null)) as {
            conversations?: ConversationListItem[];
          } | null;
          if (data && Array.isArray(data.conversations)) setConversations(data.conversations);
        }
      } catch {
        if (!cancelled) {
          setApiError("初期設定の取得に失敗しました（Cloudflare Access 認証を確認してください）");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleRepo = (repo: string) => {
    setSelectedRepos((prev) =>
      prev.includes(repo) ? prev.filter((r) => r !== repo) : [...prev, repo],
    );
  };

  const handleCreateConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPrompt.trim()) return;
    setBusyAction("creating");
    setApiError(null);
    try {
      const res = await fetch("/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: newTitle.trim() || newPrompt.trim().slice(0, 60),
          prompt: newPrompt.trim(),
          messageId: crypto.randomUUID(),
          targetRepos: selectedRepos,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        issue?: ConversationListItem;
        error?: string;
        message?: string;
      };
      if (!res.ok || !body.issue) {
        setApiError(body.message ?? body.error ?? "会話の作成に失敗しました");
        return;
      }
      setNewTitle("");
      setNewPrompt("");
      setConversations((prev) => [body.issue!, ...prev]);
      setSelectedIssue(body.issue.issueNumber);
      setMobileTab("preview");
    } finally {
      setBusyAction(null);
    }
  };

  const isRunActive = live.state?.status === "dispatching" || live.state?.status === "running";

  const handleSendFollowUp = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = followUpText.trim();
    if (!text || selectedIssue === null) return;
    setApiError(null);

    if (isRunActive) {
      live.sendFollowUp(text, {
        slideIndex: deckMetrics.index,
        slideCount: deckMetrics.total,
      });
      setFollowUpText("");
      return;
    }

    // Run has completed/idle -> dispatch continuation run with explicit continuation_run_id
    setBusyAction("continuing");
    try {
      const res = await fetch(`/api/conversations/${selectedIssue}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: text,
          messageId: crypto.randomUUID(),
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setApiError(errBody.error ?? "継続Runの起動に失敗しました");
        return;
      }
      setFollowUpText("");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelRun = async () => {
    if (selectedIssue === null) return;
    setBusyAction("cancelling");
    try {
      const res = await fetch(`/api/conversations/${selectedIssue}/cancel`, {
        method: "POST",
      });
      if (!res.ok) setApiError("Workflow 取消に失敗しました");
    } finally {
      setBusyAction(null);
    }
  };

  const handleFinalize = async () => {
    if (selectedIssue === null) return;
    setBusyAction("finalizing");
    setApiError(null);
    try {
      const res = await fetch(`/api/conversations/${selectedIssue}/finalize`, {
        method: "POST",
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setApiError(errBody.error ?? "成果物の保存に失敗しました");
      }
    } finally {
      setBusyAction(null);
    }
  };

  const statusLabel = live.state?.status ?? "idle";
  const runnerConn = live.state?.runnerConnection ?? "offline";
  const isDraft = live.jsxSource.length > 0 && !live.jsxFinalized;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-brand">
          <span>GitHub-native Generative Agent</span>
          {config && <span className="badge">{config.centralRepo}</span>}
        </div>
        <div className="topbar-badges">
          <span className={`badge status-${statusLabel}`}>Run: {statusLabel}</span>
          <span className={`badge conn-${runnerConn}`}>Runner: {runnerConn}</span>
          <span className="badge">WS: {live.wsStatus}</span>
          {isDraft && <span className="badge draft">生成中・未確定</span>}
        </div>
      </header>

      <nav className="mobile-tabs" aria-label="表示切替">
        <button
          type="button"
          className={mobileTab === "list" ? "active" : ""}
          onClick={() => setMobileTab("list")}
        >
          会話一覧
        </button>
        <button
          type="button"
          className={mobileTab === "chat" ? "active" : ""}
          onClick={() => setMobileTab("chat")}
        >
          チャット
        </button>
        <button
          type="button"
          className={mobileTab === "preview" ? "active" : ""}
          onClick={() => setMobileTab("preview")}
        >
          プレビュー ({deckMetrics.total})
        </button>
      </nav>

      <main className="workspace">
        <aside className={`pane ${mobileTab === "list" ? "mobile-active" : ""}`}>
          <div className="pane-header">
            <span>会話（Central Issue）</span>
            <button type="button" className="btn" onClick={() => void refreshConversations()}>
              更新
            </button>
          </div>
          <form className="new-conv-form" onSubmit={(e) => void handleCreateConversation(e)}>
            <input
              type="text"
              placeholder="タイトル（省略可）"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
            <textarea
              rows={3}
              placeholder="作りたいスライドの内容や調査依頼を入力…"
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
            />
            {config && config.allowedTargetRepos.length > 0 && (
              <div className="repo-checklist">
                <span>調査対象リポジトリ（許可済み）:</span>
                {config.allowedTargetRepos.map((repo) => (
                  <label key={repo}>
                    <input
                      type="checkbox"
                      checked={selectedRepos.includes(repo)}
                      onChange={() => toggleRepo(repo)}
                    />
                    <span>{repo}</span>
                  </label>
                ))}
              </div>
            )}
            <button
              type="submit"
              className="btn primary"
              disabled={busyAction !== null || !newPrompt.trim()}
            >
              {busyAction === "creating" ? "起動中…" : "新規会話を開始"}
            </button>
          </form>

          <div className="pane-scroll">
            {conversations.length === 0 ? (
              <p className="conversation-meta">まだ会話がありません。</p>
            ) : (
              conversations.map((conv) => (
                <button
                  key={conv.issueNumber}
                  type="button"
                  className={`conversation-item ${selectedIssue === conv.issueNumber ? "active" : ""}`}
                  onClick={() => {
                    setSelectedIssue(conv.issueNumber);
                    setMobileTab("chat");
                  }}
                >
                  <span className="conversation-title">
                    #{conv.issueNumber} {conv.title}
                  </span>
                  <span className="conversation-meta">
                    {new Date(conv.updatedAt).toLocaleString("ja-JP")}
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>

        <section className={`pane ${mobileTab === "chat" ? "mobile-active" : ""}`}>
          <div className="pane-header">
            <span>
              {selectedIssue !== null ? `Issue #${selectedIssue} 対話` : "会話を選択してください"}
            </span>
            {live.state?.issueUrl && (
              <a
                className="btn"
                href={live.state.issueUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                GitHub Issue ↗
              </a>
            )}
          </div>

          <div className="pane-scroll">
            {(apiError || live.lastError) && (
              <div className="error-banner" role="alert">
                {apiError ?? live.lastError}
              </div>
            )}
            {live.lastInterruptDetail && (
              <div className="chat-message">
                <div className="chat-message-head">
                  <span>中断ステータス</span>
                </div>
                {live.lastInterruptDetail}
              </div>
            )}
            {live.chatMessages.map((msg) => (
              <article key={msg.id} className={`chat-message role-${msg.role}`}>
                <div className="chat-message-head">
                  <span>{msg.role === "user" ? "あなた" : "Claude Code"}</span>
                  {msg.ackStage && <span className="ack-pill">{ACK_LABELS[msg.ackStage]}</span>}
                </div>
                <div>{msg.text}</div>
              </article>
            ))}
          </div>

          <form className="chat-composer" onSubmit={(e) => void handleSendFollowUp(e)}>
            <textarea
              rows={3}
              placeholder={
                isRunActive
                  ? "実行中のセッションへ追加指示を送る… (Ctrl/Cmd + Enter)"
                  : "前回チェックポイントから継続指示を送る…"
              }
              value={followUpText}
              disabled={selectedIssue === null || busyAction !== null}
              onChange={(e) => setFollowUpText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  void handleSendFollowUp();
                }
              }}
            />
            <div className="btn-row">
              <button
                type="submit"
                className="btn primary"
                disabled={selectedIssue === null || !followUpText.trim() || busyAction !== null}
              >
                {isRunActive ? "追加指示を送信" : "継続 Run を開始"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={!isRunActive}
                onClick={() => live.sendInterrupt()}
              >
                生成を中断
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={!isRunActive || busyAction !== null}
                onClick={() => void handleCancelRun()}
              >
                Workflow 取消
              </button>
            </div>
          </form>
        </section>

        <section className={`pane ${mobileTab === "preview" ? "mobile-active" : ""}`}>
          <div className="pane-header">
            <span>
              suraido.js ライブプレビュー（Rev {deckMetrics.revision} / {deckMetrics.index + 1} of{" "}
              {Math.max(1, deckMetrics.total)}）
            </span>
            <div className="btn-row">
              <button
                type="button"
                className="btn"
                onClick={() =>
                  previewRef.current?.post(makePreviewMessage({ type: "navigate", action: "prev" }))
                }
              >
                ← 前へ
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  previewRef.current?.post(makePreviewMessage({ type: "navigate", action: "next" }))
                }
              >
                次へ →
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  previewRef.current?.post(
                    makePreviewMessage({ type: "navigate", action: "overview" }),
                  )
                }
              >
                一覧 (o)
              </button>
            </div>
          </div>

          <div className="preview-stage-wrap">
            {deckMetrics.errorCount > 0 && (
              <div className="error-banner">
                JSX パース警告 ({deckMetrics.errorCount}件) — 直前の有効なスライド表示を維持中:{" "}
                {deckMetrics.errors[deckMetrics.errors.length - 1]}
              </div>
            )}
            <SlidePreviewFrame ref={previewRef} onDeckState={setDeckMetrics} />
          </div>

          <footer className="preview-footer">
            <div className="btn-row">
              <span className="badge">
                Session保存: {live.state?.persistence.sessionSaved ?? "unknown"}
              </span>
              <span className="badge">
                Artifact保存: {live.state?.persistence.artifactSaved ?? "unknown"}
              </span>
            </div>
            <div className="btn-row">
              {selectedIssue !== null && (
                <>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!live.jsxSource || busyAction !== null}
                    onClick={() => void handleFinalize()}
                  >
                    {busyAction === "finalizing" ? "保存中…" : "確定・GitHub保存"}
                  </button>
                  <a
                    className="btn"
                    href={`/api/conversations/${selectedIssue}/export/html`}
                    download
                  >
                    HTML ダウンロード
                  </a>
                  <a
                    className="btn"
                    href={`/api/conversations/${selectedIssue}/export/jsx`}
                    download
                  >
                    JSX ダウンロード
                  </a>
                </>
              )}
              {live.state?.persistence.artifactUrl && (
                <a
                  className="btn"
                  href={live.state.persistence.artifactUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  GitHub Artifact ↗
                </a>
              )}
            </div>
          </footer>
        </section>
      </main>
    </div>
  );
}
