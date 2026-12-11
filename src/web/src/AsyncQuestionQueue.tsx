import { useEffect, useId, useState } from "react";
import { api } from "./api";
import type { AsyncQuestionReply } from "./question-reply";
import "./async-question-queue.css";

type AsyncQuestion = {
  questionItemId: string;
  title: string;
  options: string[];
  state: "open" | "sending" | "sent" | "uncertain";
};

export function AsyncQuestionQueue({
  threadId,
  connected,
  editable,
  send,
}: {
  threadId: string;
  connected: boolean;
  editable: boolean;
  send: (reply: AsyncQuestionReply) => Promise<unknown>;
}) {
  const [questions, setQuestions] = useState<AsyncQuestion[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [sync, setSync] = useState(0);
  const panelId = useId();

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    let reading = false;
    let changed = false;
    const refresh = async () => {
      if (reading) {
        changed = true;
        return;
      }
      reading = true;
      try {
        const snapshot = await api<{ data: AsyncQuestion[] }>(
          `/threads/${encodeURIComponent(threadId)}/async-questions`,
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(45000),
            ]),
          },
        );
        if (!controller.signal.aborted) {
          setQuestions(snapshot.data ?? []);
          setLoadError(false);
        }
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
    const onChange = (event: Event) => {
      const target = (event as CustomEvent<string>).detail;
      if (!target || target === threadId) void refresh();
    };
    window.addEventListener("samaya:async-questions", onChange);
    void refresh();
    return () => {
      controller.abort();
      window.removeEventListener("samaya:async-questions", onChange);
    };
  }, [threadId, connected, sync]);

  const question = questions[0];
  if (!question && !loadError) return null;
  return (
    <section className="async-question-queue" aria-label="异步提问">
      {question && (
        <button
          type="button"
          className="quiet async-question-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => setExpanded((open) => !open)}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> 待回答{" "}
          {questions.length}
        </button>
      )}
      {loadError && (
        <div className="async-question-status" role="status">
          待答问题暂时无法同步
          <button
            type="button"
            className="quiet"
            disabled={!connected}
            onClick={() => setSync((n) => n + 1)}
          >
            重试
          </button>
        </div>
      )}
      <div id={panelId} hidden={!expanded}>
        {question && (
          <QuestionForm
            key={question.questionItemId}
            question={question}
            disabled={!connected || !editable || loadError}
            send={async (reply) => {
              try {
                return await send(reply);
              } finally {
                setSync((n) => n + 1);
              }
            }}
          />
        )}
      </div>
    </section>
  );
}

function QuestionForm({
  question,
  disabled,
  send,
}: {
  question: AsyncQuestion;
  disabled: boolean;
  send: (reply: AsyncQuestionReply) => Promise<unknown>;
}) {
  const name = useId();
  const [choice, setChoice] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const answer = (choice ?? custom).trim();
  const blocked = disabled || submitting || question.state !== "open";
  const status = {
    open: "",
    sending: "正在提交答复",
    sent: "答复已发送，等待 Codex 记入对话",
    uncertain: "答复结果待确认，正在核对回执",
  }[question.state];

  async function submit() {
    if (blocked || !answer) return;
    setError("");
    setSubmitting(true);
    try {
      await send({ questionItemId: question.questionItemId, answer });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "提交答复失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className="async-question-form decision-request"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={blocked}>
        <legend>{question.title}</legend>
        {question.options.map((option) => (
          <label className="decision-option" key={option}>
            <input
              type="radio"
              name={name}
              checked={choice === option}
              onChange={() => setChoice(option)}
            />
            <img
              alt=""
              src={
                choice === option
                  ? "/figma/decision-check.svg"
                  : "/figma/decision-circle.svg"
              }
            />
            <span className="decision-label">{option}</span>
          </label>
        ))}
        <label className="async-question-custom">
          {question.options.length ? "自填回答" : "你的回答"}
          <textarea
            rows={2}
            value={custom}
            onChange={(event) => {
              setCustom(event.target.value);
              setChoice(null);
            }}
          />
        </label>
      </fieldset>
      {status && (
        <div className="async-question-status" role="status">
          {status}
        </div>
      )}
      {error && (
        <div className="async-question-status" role="alert">
          {error}
        </div>
      )}
      <button className="primary" type="submit" disabled={blocked || !answer}>
        {submitting ? "提交中…" : "提交答复"}
      </button>
    </form>
  );
}
