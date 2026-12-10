import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { SuggestionView, rpcContract } from "./contract.ts";
import "./app.css";

const HIDDEN: SuggestionView = { state: "hidden" };

function useSuggestion(threadId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [view, setView] = useState<SuggestionView>(HIDDEN);

  const load = useCallback(
    (method: "suggestion" | "retry") => {
      if (threadId === null) return;
      rpc.call(method, { threadId }).then(setView, (error: unknown) =>
        setView({
          state: "failed",
          error: `Next Prompt plugin did not respond: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
    },
    [rpc, threadId],
  );

  useEffect(() => setView(HIDDEN), [threadId]);

  // Signals sent while disconnected are lost, so re-read after reconnecting.
  const connected = connection === "connected";
  useEffect(() => {
    if (connected) load("suggestion");
  }, [connected, load]);

  useRealtime("suggestion-changed", (payload) => {
    const changed =
      typeof payload === "object" && payload !== null && "threadId" in payload
        ? payload.threadId
        : null;
    if (changed === threadId) load("suggestion");
  });

  const dismiss = useCallback(() => {
    setView(HIDDEN);
    if (threadId !== null) void rpc.call("dismiss", { threadId });
  }, [rpc, threadId]);

  const retry = useCallback(() => {
    setView({ state: "pending", startedAt: Date.now() });
    load("retry");
  }, [load]);

  return { view, dismiss, retry };
}

function useElapsedSeconds(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? 0 : Math.max(0, Math.round((now - since) / 1000));
}

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      aria-label="Dismiss"
      className="next-prompt-icon-button"
      onClick={onClick}
      title="Dismiss"
      type="button"
    >
      <Icon name="X" aria-hidden />
    </button>
  );
}

function NextPromptBanner() {
  const composer = useComposer();
  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const { view, dismiss, retry } = useSuggestion(threadId);
  const elapsed = useElapsedSeconds(
    view.state === "pending" ? view.startedAt : null,
  );

  useEffect(() => composer.onSubmitted(dismiss), [composer, dismiss]);

  if (view.state === "hidden" || !composer.isEmpty) return null;

  switch (view.state) {
    case "pending":
      return (
        <div className="next-prompt-banner next-prompt-status" role="status">
          <Icon name="Loading" className="next-prompt-spin" aria-hidden />
          <span>Writing next prompts… {elapsed}s</span>
        </div>
      );
    case "failed":
      return (
        <div className="next-prompt-banner next-prompt-status" role="alert">
          <Icon
            name="AlertCircle"
            fallback="AlertTriangle"
            className="next-prompt-error-icon"
            aria-hidden
          />
          <span className="next-prompt-error" title={view.error}>
            No next prompts: {view.error}
          </span>
          <button className="next-prompt-text" onClick={retry} type="button">
            Retry
          </button>
          <DismissButton onClick={dismiss} />
        </div>
      );
    case "none":
      return (
        <div className="next-prompt-banner next-prompt-status" role="status">
          <span>No obvious next step</span>
          <button className="next-prompt-text" onClick={retry} type="button">
            Try again
          </button>
          <DismissButton onClick={dismiss} />
        </div>
      );
    case "ready":
      return (
        <div className="next-prompt-banner">
          {view.options.map((text) => (
            <button
              className="next-prompt-text"
              key={text}
              onClick={() => {
                composer.insert(text, { at: "end" });
                composer.focus();
                dismiss();
              }}
              title={text}
              type="button"
            >
              {text}
            </button>
          ))}
          <DismissButton onClick={dismiss} />
        </div>
      );
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "next-prompt",
    scopes: ["thread"],
    banners: [{ id: "suggestion", chrome: "bare", component: NextPromptBanner }],
  });
});
