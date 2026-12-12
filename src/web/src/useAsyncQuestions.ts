import { useCallback, useEffect, useRef, useState } from "react";
import { api, pendingOperations } from "./api";
import type { PendingOperation } from "./api";
import type { AsyncQuestionReply } from "./question-reply";
import type { Receipt } from "./types";

export type AsyncQuestion = {
  questionItemId: string;
  sourceItemId: string;
  turnId: string;
  title: string;
  options: string[];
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
export function useAsyncQuestions({
  threadId,
  connected,
  editable,
  send,
}: QuestionSession) {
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
        setQuestions(next);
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
  }, [threadId, connected, path, finish]);

  return {
    questions,
    loadError,
    connected,
    disabled: !connected || !editable || loadError,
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
        reload.current();
      }
    },
  };
}
