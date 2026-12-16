import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { useAsyncQuestions } from "./useAsyncQuestions";
import type { AsyncQuestion, QuestionSession } from "./useAsyncQuestions";
import { AsyncQuestionContext, questionAnchor } from "./async-question-context";
import { questionIdentity, questionParts } from "./question-reply";
import type { AnswerDraft } from "./async-question-context";
import type { NativeQuestion } from "./question-reply";
import "./async-question-queue.css";

export function AsyncQuestionsProvider({
  children,
  showWork,
  ...session
}: QuestionSession & { children: ReactNode; showWork: () => void }) {
  // Keep edits within this thread when the reader remounts on a tab change.
  const [drafts] = useState(() => new Map<string, AnswerDraft>());
  const queue = useAsyncQuestions(session, drafts);
  useEffect(() => {
    const pending = new Set(queue.questions.map((q) => q.questionItemId));
    for (const id of drafts.keys()) if (!pending.has(id)) drafts.delete(id);
  }, [drafts, queue.questions]);
  const [originals, setOriginals] = useState(new Set<string>());
  const [destination, setDestination] = useState("");
  const [missing, setMissing] = useState(false);
  const register = useCallback((ids: string[]) => {
    setOriginals((old) => new Set([...old, ...ids]));
    return () =>
      setOriginals((old) => {
        const next = new Set(old);
        for (const id of ids) next.delete(id);
        return next;
      });
  }, []);
  const locate = (id?: string) => {
    if (id) showWork();
    setMissing(false);
    setDestination(id ?? "next");
  };
  const stop = useCallback((failed = false) => {
    setDestination("");
    setMissing(failed);
  }, []);
  const target = queue.questions.find((q) =>
    destination === "next"
      ? q.state === "open"
      : q.questionItemId === destination,
  );
  const locating = !!target;
  useEffect(() => {
    if (!destination) return;
    const timer = setTimeout(() => stop(locating), locating ? 30000 : 0);
    return () => clearTimeout(timer);
  }, [destination, locating, stop]);
  return (
    <AsyncQuestionContext.Provider
      value={{
        ...queue,
        drafts,
        originals,
        register,
        locate,
        target,
        stop,
        missing,
      }}
    >
      {children}
    </AsyncQuestionContext.Provider>
  );
}

export function AsyncQuestionQueue() {
  const queue = useContext(AsyncQuestionContext);
  if (!queue) return null;
  const {
    questions,
    loadError,
    connected,
    retry,
    locate,
    target,
    stop,
    missing,
  } = queue;
  const question = questions[0];
  if (!question && !loadError) return null;
  return (
    <section className="async-question-queue" aria-label="异步提问">
      {question && (
        <button
          type="button"
          className="quiet async-question-toggle"
          aria-busy={!!target}
          aria-description={target ? "再次点击取消定位" : "定位待回答问题"}
          onClick={() => (target ? stop() : locate(question.questionItemId))}
        >
          待回答 {questions.length}
        </button>
      )}
      {questions.some((q) => q.state === "open") && (
        <button
          type="button"
          className="quiet async-question-clear"
          disabled={queue.disabled}
          aria-label="忽略全部待回答问题"
          title="忽略本会话全部待回答问题"
          onClick={() => {
            stop();
            void queue.skipAll();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
      {question && queue.clearError && (
        <span className="async-question-status" role="status">
          未能忽略问题，请重试
        </span>
      )}
      {question && missing && !loadError && (
        <span className="async-question-status" role="status">
          原题暂未加载，请重试
        </span>
      )}
      {loadError && (
        <div className="async-question-status" role="status">
          待答问题暂时无法同步
          <button
            type="button"
            className="quiet"
            disabled={!connected}
            onClick={retry}
          >
            重试
          </button>
        </div>
      )}
    </section>
  );
}

export function InlineQuestions({
  itemId,
  turnId,
  questions,
  text,
  children,
}: {
  itemId: string;
  turnId: string;
  questions: NativeQuestion[];
  text: string;
  children: (markdown: string) => ReactNode;
}) {
  const queue = useContext(AsyncQuestionContext);
  const register = queue?.register;
  useEffect(
    () =>
      register?.(
        questions.flatMap((q, index) =>
          typeof q?.title === "string" && q.title.trim()
            ? [questionIdentity(itemId, index)]
            : [],
        ),
      ),
    [register, itemId, questions],
  );

  const relevant = queue?.questions.filter(
    (q) => q.turnId === turnId && q.sourceItemId === itemId,
  );
  if (!queue || (!relevant?.length && text)) return children(text);
  const render = (index: number) => {
    const id = questionIdentity(itemId, index);
    const question = relevant?.find((q) => q.questionItemId === id);
    if (question) return <QuestionForm key={id} question={question} />;
    const original = questions[index];
    if (typeof original?.title !== "string") return null;
    const options = Array.isArray(original.options) ? original.options : [];
    return (
      <Fragment key={id}>
        {children([original.title, ...options.map((o) => `- ${o}`)].join("\n"))}
      </Fragment>
    );
  };
  const parts = questionParts(text, questions);
  if (parts)
    return parts.map((part, index) =>
      typeof part === "number"
        ? render(part)
        : part.trim() && <Fragment key={index}>{children(part)}</Fragment>,
    );
  // Unexpected native formatting: retain the source without showing the same
  // prompt twice. A separate introduction stays visible.
  const overlaps = questions.some(
    (q) => typeof q?.title === "string" && text.includes(q.title),
  );
  return (
    <>
      {text &&
        (overlaps ? (
          <details>
            <summary>查看原文</summary>
            {children(text)}
          </details>
        ) : (
          children(text)
        ))}
      {questions.map((_, index) => render(index))}
    </>
  );
}

function QuestionForm({ question }: { question: AsyncQuestion }) {
  const { disabled, skip, send, drafts, locate } =
    useContext(AsyncQuestionContext)!;
  const name = useId();
  const [{ choice, custom }, setDraft] = useState<AnswerDraft>(
    () => drafts.get(question.questionItemId) ?? { choice: null, custom: "" },
  );
  function edit(next: AnswerDraft) {
    drafts.set(question.questionItemId, next);
    setDraft(next);
  }
  const [pendingAction, setPendingAction] = useState<"reply" | "skip" | null>(
    null,
  );
  const [error, setError] = useState("");
  const answer = (choice ?? custom).trim();
  const busy = disabled || pendingAction !== null;
  const blocked = busy || question.state !== "open";
  const canSkip = question.state === "open" || question.state === "uncertain";
  const status = {
    open: "",
    sending: "正在提交答复",
    sent: "",
    uncertain: "答复结果待确认，正在核对回执",
  }[question.state];

  async function act(action: "reply" | "skip") {
    if (busy || (action === "skip" ? !canSkip : blocked || !answer)) return;
    const form = document.getElementById(
      questionAnchor(question.questionItemId),
    );
    setError("");
    setPendingAction(action);
    try {
      if (action === "skip") await skip(question.questionItemId);
      else if (
        !(await send({ questionItemId: question.questionItemId, answer }))
      )
        return;
      // A delayed confirmation must not interrupt typing in another field.
      if (
        document.activeElement === document.body ||
        form?.contains(document.activeElement)
      )
        locate();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : action === "skip"
            ? "跳过问题失败"
            : "提交答复失败",
      );
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <form
      id={questionAnchor(question.questionItemId)}
      tabIndex={-1}
      aria-label={question.title}
      className="async-question-form decision-request"
      onSubmit={(event) => {
        event.preventDefault();
        void act("reply");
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
              onChange={() => edit({ choice: option, custom })}
            />
            <span className="async-question-choice-mark" aria-hidden="true" />
            <span className="decision-label">{option}</span>
          </label>
        ))}
        <label className="async-question-custom">
          {question.options.length ? "自填回答" : "你的回答"}
          <textarea
            rows={2}
            value={custom}
            onChange={(event) =>
              edit({ custom: event.target.value, choice: null })
            }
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
      <div className="async-question-actions">
        <button
          className="primary async-question-submit"
          type="submit"
          disabled={blocked || !answer}
        >
          {pendingAction === "reply" ? "提交中…" : "提交答复"}
        </button>
        {canSkip && (
          <button
            className="quiet async-question-skip"
            type="button"
            disabled={busy}
            onClick={() => void act("skip")}
          >
            {pendingAction === "skip" ? "跳过中…" : "跳过"}
          </button>
        )}
      </div>
    </form>
  );
}
