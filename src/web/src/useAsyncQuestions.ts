import { useCallback, useEffect, useRef, useState } from "react";
import { api, pendingOperations } from "./api";
import type { PendingOperation } from "./api";
import type { AsyncQuestionReply } from "./question-reply";
import type { AnswerDraft } from "./async-question-context";
import type { Receipt } from "./types";

export type AsyncQuestion = {
  questionItemId: string;
  sourceItemId: string;
  turnId: string;
  title: string;
  options: string[];
  expiresAtMs?: number;
  state: "open" | "sending" | "sent" | "uncertain";
};

export type QuestionSession = {
  threadId: string;
  connected: boolean;
  editable: boolean;
  send: (reply: AsyncQuestionReply) => Promise<Receipt | null>;
};

// The owning view is keyed by thread. Keep successful replies and skips out of
// older in-flight snapshots, including those from a server still returning "sent".
export function useAsyncQuestions(
  { threadId, connected, editable, send }: QuestionSession,
  drafts: Map<string, AnswerDraft>,
) {
  const inFlight = useRef(new Set<string>());
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(false);
  const [questions, setQuestions] = useState<AsyncQuestion[]>([]);
  const [loadError, setLoadError] = useState(false);
  const resolved = useRef(new Set<string>());
  const reload = useRef(() => {});
  const path = `/threads/${encodeURIComponent(threadId)}/async-questions`;
  const finish = useCallback((id: string) => {
    if (resolved.current.has(id)) return;
    resolved.current.add(id);
    setQuestions((list) => list.filter((q) => q.questionItemId !== id));
  }, []);

  useEffect(() => {
    const expires = questions.flatMap((q) =>
      q.state === "open" && q.expiresAtMs && q.expiresAtMs > Date.now()
        ? [q.expiresAtMs]
        : [],
    );
    if (!expires.length) return;
    const timer = window.setTimeout(
      () => reload.current(),
      Math.min(
        2147483647,
        Math.max(0, Math.min(...expires) - Date.now() + 100),
      ),
    );
    return () => window.clearTimeout(timer);
  }, [questions]);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    let reading = false;
    let changed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (reading) {
        changed = true;
        return;
      }
      reading = true;
      try {
        const snapshot = await api<{ data: AsyncQuestion[] }>(path, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(45000),
          ]),
        });
        if (controller.signal.aborted) return;
        const uncertain = new Set(
          pendingOperations()
            .filter((op) => op.threadId === threadId && op.uncertain)
            .map((op) => op.asyncQuestionItemId),
        );
        const next: AsyncQuestion[] = [];
        for (const q of snapshot.data ?? []) {
          if (q.state === "sent") resolved.current.add(q.questionItemId);
          if (!resolved.current.has(q.questionItemId))
            next.push(
              q.state === "open" && uncertain.has(q.questionItemId)
                ? { ...q, state: "uncertain" }
                : q,
            );
        }
        setQuestions((old) => {
          const kept = old.filter((q) => {
            const id = q.questionItemId;
            const draft = drafts.get(id);
            return (
              !!q.expiresAtMs &&
              q.expiresAtMs <= Date.now() &&
              !resolved.current.has(id) &&
              !next.some((row) => row.questionItemId === id) &&
              (inFlight.current.has(id) ||
                uncertain.has(id) ||
                draft?.choice ||
                draft?.custom.trim())
            );
          });
          return kept.concat(next);
        });
        setLoadError(false);
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      } finally {
        reading = false;
        if (changed && !controller.signal.aborted) {
          changed = false;
          void refresh();
        }
      }
    };
    // Collapse the claim, operation and native echo into one read. Local
    // success is handled synchronously, independent of this reconciliation.
    const schedule = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 80);
    };
    const onChange = (event: Event) => {
      const target = (event as CustomEvent<string>).detail;
      if (!target || target === threadId) schedule();
    };
    const onReceipt = (event: Event) => {
      const { entry, receipt } = (
        event as CustomEvent<{
          entry: PendingOperation;
          receipt: Receipt;
        }>
      ).detail;
      if (entry?.threadId !== threadId || !entry.asyncQuestionItemId) return;
      if (receipt.state === "succeeded") finish(entry.asyncQuestionItemId);
      else schedule();
    };
    reload.current = schedule;
    window.addEventListener("samaya:async-questions", onChange);
    window.addEventListener("samaya:receipt-resolved", onReceipt);
    void refresh();
    return () => {
      clearTimeout(timer);
      controller.abort();
      reload.current = () => {};
      window.removeEventListener("samaya:async-questions", onChange);
      window.removeEventListener("samaya:receipt-resolved", onReceipt);
    };
  }, [threadId, connected, path, finish, drafts]);

  return {
    questions,
    loadError,
    connected,
    disabled: !connected || !editable || loadError || clearing,
    clearError,
    skipAll: async () => {
      if (clearing) return;
      const questionItemIds = questions
        .filter(
          (q) => q.state === "open" && !inFlight.current.has(q.questionItemId),
        )
        .map((q) => q.questionItemId);
      if (!questionItemIds.length) return;
      setClearing(true);
      setClearError(false);
      try {
        const { skipped } = await api<{ skipped: string[] }>(
          path + "/skip-all",
          {
            method: "POST",
            body: JSON.stringify({ questionItemIds }),
            signal: AbortSignal.timeout(45000),
          },
        );
        for (const id of skipped) resolved.current.add(id);
        setQuestions((list) =>
          list.filter((q) => !resolved.current.has(q.questionItemId)),
        );
      } catch {
        setClearError(true);
      } finally {
        setClearing(false);
        reload.current();
      }
    },
    retry: () => reload.current(),
    skip: async (questionItemId: string) => {
      try {
        await api(`${path}/skip`, {
          method: "POST",
          body: JSON.stringify({ questionItemId }),
          signal: AbortSignal.timeout(45000),
        });
        finish(questionItemId);
      } finally {
        reload.current();
      }
    },
    send: async (reply: AsyncQuestionReply) => {
      try {
        inFlight.current.add(reply.questionItemId);
        const receipt = await send(reply);
        if (!receipt) throw new Error("此问题正在提交中。");
        if (receipt.state !== "succeeded") return false;
        finish(reply.questionItemId);
        return true;
      } catch (failure) {
        if (
          !pendingOperations().some(
            (op) =>
              op.uncertain &&
              op.threadId === threadId &&
              op.asyncQuestionItemId === reply.questionItemId,
          )
        )
          throw failure;
        setQuestions((list) =>
          list.map((q) =>
            q.questionItemId === reply.questionItemId
              ? { ...q, state: "uncertain" }
              : q,
          ),
        );
        return false;
      } finally {
        inFlight.current.delete(reply.questionItemId);
        reload.current();
      }
    },
  };
}
