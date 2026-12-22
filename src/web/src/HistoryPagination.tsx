import { AsyncQuestionContext, questionAnchor } from "./async-question-context";
import { preserveMessagePosition } from "./reading-position";
import { useContext, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

import { createPortal } from "react-dom";
import { api } from "./api";
import { ItemView } from "./components";
import { historyItem } from "./work-history";
import type { ItemEntry } from "./types";

type QuestionWindow = {
  turnId: string;
  data: ItemEntry[];
  earlier: boolean;
  finished: boolean;
  newer: boolean;
};

export type HistoryPage = {
  turnId: string;
  ready: boolean;
  cursor: string | null;
  error: string;
  load: () => Promise<number>;
  retry: () => Promise<number>;
};

function focusQuestion(reader: HTMLElement, form: HTMLElement) {
  // scrollIntoView can move the task pane and its fixed header/footer too.
  const rect = form.getBoundingClientRect();
  const top = rect.top - reader.getBoundingClientRect().top - reader.clientTop;
  const spare = reader.clientHeight - rect.height;
  if (top < 0 || top > spare) {
    const inset =
      spare >= 0
        ? spare / 2
        : parseFloat(getComputedStyle(form).scrollMarginBlockStart) || 0;
    reader.scrollTop += top - inset;
    preserveMessagePosition(form);
  }
  form.focus({ preventScroll: true });
}

// Keep the spinner outside the scrolling content and its pagination height budget.
function HistoryProgress({
  region,
  pending,
  earlier,
  finished,
}: {
  region: RefObject<HTMLElement | null>;
  pending: boolean;
  earlier: boolean;
  finished: boolean;
}) {
  const started = useRef<number | null>(null);
  const [surface, setSurface] = useState<Element | null>(null);
  useEffect(() => {
    const host = region.current?.closest(".reading-surface");
    if (!host) return;
    // Bridge the layout frames between consecutive cursor requests.
    const now = performance.now();
    if (pending) started.current ??= now;
    const elapsed = now - (started.current ?? now);
    const timer = window.setTimeout(
      () => {
        if (!pending) started.current = null;
        setSurface(pending ? host : null);
      },
      pending ? Math.max(0, 150 - elapsed) : 180,
    );
    return () => window.clearTimeout(timer);
  }, [pending, region]);
  if (!surface) return null;
  return createPortal(
    <span className="history-progress" data-pending={pending} role="status">
      <span className="history-loading-icon" aria-hidden="true" />
      {!finished && (
        <span className="sr-only">
          {earlier ? "正在加载更早的对话" : "正在加载对话"}
        </span>
      )}
    </span>,
    surface,
  );
}

// One reader-facing boundary owns both native pagination levels.
export function HistoryPagination({
  tid,
  region,
  pages,
  hasEarlierTurns,
  loadEarlierTurns,
  error,
  retryTurns,
}: {
  tid: string;
  region: RefObject<HTMLElement | null>;
  pages: (HistoryPage | undefined)[];
  hasEarlierTurns: boolean;
  loadEarlierTurns: () => Promise<number>;
  error: string;
  retryTurns: () => Promise<unknown>;
}) {
  const { target: jump, stop } = useContext(AsyncQuestionContext) ?? {};
  const [earlier, setEarlier] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [focused, setFocused] = useState<QuestionWindow | null>(null);
  const [fallback, setFallback] = useState("");
  const [windowError, setWindowError] = useState(false);
  const [moving, setMoving] = useState(false);
  const busy = useRef(false);
  const initialDone = useRef(false);
  const armed = useRef(false);
  const batch = useRef<{ height: number; requests: number } | null>(null);
  const pageError = pages.find((p) => p?.error);
  const failure = error || pageError?.error;
  const ready = pages.every((p) => p?.ready);
  const more = hasEarlierTurns || pages.some((p) => p?.cursor);
  const finished = !more && ready && !loading;

  const path = "/threads/" + encodeURIComponent(tid) + "/turns/";
  const questionId = jump?.questionItemId;
  const turnId = jump?.turnId;
  const source = jump?.sourceItemId;
  useEffect(() => {
    if (!questionId || !source || !turnId || !ready || fallback === questionId)
      return;
    if (document.getElementById(questionAnchor(questionId))) return;
    const controller = new AbortController();
    api<QuestionWindow>(
      path +
        encodeURIComponent(turnId) +
        "/item-window?anchor=" +
        encodeURIComponent(source),
      {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
      },
    )
      .then((page) => {
        if (controller.signal.aborted) return;
        if (!page.data?.some((row) => row.item.id === source)) throw Error();
        setWindowError(false);
        setFocused({ ...page, turnId });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFocused(null);
          setFallback(questionId);
        }
      });
    return () => controller.abort();
  }, [path, questionId, turnId, source, ready, fallback]);

  async function move(direction: "earlier" | "newer") {
    if (!focused || moving) return;
    const anchor = focused.data.at(direction === "earlier" ? 0 : -1)!.item.id;
    setMoving(true);
    setWindowError(false);
    try {
      const page = await api<QuestionWindow>(
        path +
          encodeURIComponent(focused.turnId) +
          "/item-window?anchor=" +
          encodeURIComponent(anchor) +
          "&direction=" +
          direction,
        { signal: AbortSignal.timeout(12000) },
      );
      setFocused((old) =>
        old !== focused
          ? old
          : page.data.length
            ? { ...page, turnId: focused.turnId }
            : { ...old, [direction]: false },
      );
      const reader = region.current?.closest(".detail-scroll");
      if (reader) reader.scrollTop = 0;
    } catch {
      setWindowError(true);
    } finally {
      setMoving(false);
    }
  }
  useEffect(() => {
    const reader = region.current?.closest<HTMLElement>(".detail-scroll");
    if (!reader) return;
    let active = true;
    let previousTop = reader.scrollTop;
    let touchY = 0;
    const request = (load: HistoryPage["load"]) => {
      busy.current = true;
      setEarlier(initialDone.current && !jump);
      setLoading(true);
      void load()
        .then((requests) => {
          if (batch.current) batch.current.requests += requests;
        })
        .finally(() => {
          busy.current = false;
          setLoading(false);
          setRevision((n) => n + 1);
        });
    };
    const check = () => {
      if (!active) return;
      if (jump && stop) {
        batch.current = null;
        armed.current = false;
        const form = region.current?.querySelector<HTMLElement>(
          (focused ? ".question-window " : "") +
            "#" +
            CSS.escape(questionAnchor(jump.questionItemId)),
        );
        if (
          !form &&
          focused &&
          document.getElementById(questionAnchor(jump.questionItemId))
        ) {
          setFocused(null);
          return;
        }
        if (form && region.current?.contains(form)) {
          focusQuestion(reader, form);
          initialDone.current = true;
          stop();
          return;
        }
        if (fallback !== jump.questionItemId) return;
        // The queue can refer to a turn or item beyond the normal reader budget.
        // Only page through items within the target turn.
        if (busy.current) return;
        const page = pages.find((p) => p?.turnId === jump.turnId);
        if (error || page?.error) return stop(true);
        if (!ready) return;
        if (page?.cursor) request(page.load);
        else if (!page && hasEarlierTurns) request(loadEarlierTurns);
        else stop(true);
        return;
      }
      if (focused || busy.current || failure || !ready) return;
      if (!more) {
        batch.current = null;
        initialDone.current = true;
        return;
      }
      // Decision panels elsewhere in the reader do not count as recovered conversation.
      const height = region.current?.scrollHeight || reader.scrollHeight;
      const target = reader.clientHeight * 2;
      if (!batch.current) {
        if (!initialDone.current && height >= target)
          initialDone.current = true;
        if (initialDone.current && !(armed.current && reader.scrollTop <= 240))
          return;
        batch.current = { height, requests: 0 };
      }
      const incomplete = pages.find((p) => p?.cursor);
      if (
        batch.current.requests + (incomplete ? 1 : 2) > 6 ||
        height - batch.current.height >= target
      ) {
        batch.current = null;
        initialDone.current = true;
        armed.current = false;
        return;
      }
      request(incomplete ? incomplete.load : loadEarlierTurns);
    };
    const scroll = () => {
      if (reader.scrollTop < previousTop) armed.current = true;
      previousTop = reader.scrollTop;
      check();
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        armed.current = true;
        check();
      }
    };
    const key = (event: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
        armed.current = true;
        check();
      }
    };
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY || 0;
    };
    const touchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY || 0;
      if (y > touchY) {
        armed.current = true;
        check();
      }
      touchY = y;
    };
    reader.addEventListener("scroll", scroll);
    reader.addEventListener("wheel", wheel, { passive: true });
    reader.addEventListener("keydown", key);
    reader.addEventListener("touchstart", touchStart, { passive: true });
    reader.addEventListener("touchmove", touchMove, { passive: true });
    // Commit/layout and the child's paging report must settle before choosing the next cursor.
    const frame = requestAnimationFrame(check);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      reader.removeEventListener("scroll", scroll);
      reader.removeEventListener("wheel", wheel);
      reader.removeEventListener("keydown", key);
      reader.removeEventListener("touchstart", touchStart);
      reader.removeEventListener("touchmove", touchMove);
    };
  }, [
    region,
    pages,
    ready,
    more,
    failure,
    loadEarlierTurns,
    revision,
    jump,
    focused,
    fallback,
    stop,
    hasEarlierTurns,
    error,
  ]);

  useEffect(() => {
    const submitted = (event: Event) => {
      if ((event as CustomEvent).detail.threadId !== tid) return;
      if (jump) stop?.();
      setFocused(null);
    };
    window.addEventListener("samaya:input-queued", submitted);
    return () => window.removeEventListener("samaya:input-queued", submitted);
  }, [tid, jump, stop]);

  async function retry() {
    if (busy.current) return;
    busy.current = true;
    setEarlier(true);
    setLoading(true);
    batch.current = null;
    armed.current = true;
    initialDone.current = false;
    try {
      await (error ? retryTurns() : pageError?.retry());
    } finally {
      busy.current = false;
      setLoading(false);
      setRevision((n) => n + 1);
    }
  }

  if (focused)
    return (
      <section className="question-window" aria-label="原题所在的对话记录">
        <div className="history-pagination">
          {focused.earlier && (
            <button disabled={moving} onClick={() => void move("earlier")}>
              更早消息
            </button>
          )}
          {focused.newer && (
            <button disabled={moving} onClick={() => void move("newer")}>
              较新消息
            </button>
          )}
          <button
            onClick={() => {
              stop?.();
              setFocused(null);
              requestAnimationFrame(() => {
                const reader = region.current?.closest(".detail-scroll");
                if (reader) reader.scrollTop = reader.scrollHeight;
              });
            }}
          >
            返回最新消息
          </button>
          {windowError && <span role="alert">此页暂时无法读取，请重试</span>}
        </div>
        {!focused.data.some(({ item }) =>
          ["userMessage", "agentMessage", "plan"].includes(item.type),
        ) && (
          <p className="work-history-notice">
            本页仅有执行记录，可继续翻页查看对话。
          </p>
        )}
        {focused.data.map((entry) => {
          const item = historyItem(entry);
          return ["userMessage", "agentMessage", "plan"].includes(item.type) ? (
            <ItemView
              key={item.id}
              item={item}
              turnId={focused.turnId}
              threadId={tid}
            />
          ) : null;
        })}
      </section>
    );
  return (
    <div className="history-pagination" data-history-before={more || !ready}>
      {failure ? (
        <span role="alert" title={failure}>
          更早对话加载失败{" "}
          <button onClick={() => void retry()} disabled={loading}>
            重试
          </button>
        </span>
      ) : (
        <>
          {finished && <span>已到对话起点</span>}
          <HistoryProgress
            region={region}
            pending={loading || !ready}
            earlier={earlier}
            finished={finished}
          />
        </>
      )}
    </div>
  );
}
