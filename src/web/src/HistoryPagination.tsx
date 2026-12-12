import { AsyncQuestionContext, questionAnchor } from "./async-question-context";
import { preserveMessagePosition } from "./reading-position";
import { useContext, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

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

// One reader-facing boundary owns both native pagination levels.
export function HistoryPagination({
  region,
  pages,
  hasEarlierTurns,
  loadEarlierTurns,
  error,
  retryTurns,
}: {
  region: RefObject<HTMLElement | null>;
  pages: (HistoryPage | undefined)[];
  hasEarlierTurns: boolean;
  loadEarlierTurns: () => Promise<number>;
  error: string;
  retryTurns: () => Promise<unknown>;
}) {
  const { target: jump, stop } = useContext(AsyncQuestionContext) ?? {};
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const busy = useRef(false);
  const initialDone = useRef(false);
  const armed = useRef(false);
  const batch = useRef<{ height: number; requests: number } | null>(null);
  const pageError = pages.find((p) => p?.error);
  const failure = error || pageError?.error;
  const ready = pages.every((p) => p?.ready);
  const more = hasEarlierTurns || pages.some((p) => p?.cursor);

  useEffect(() => {
    const reader = region.current?.closest<HTMLElement>(".detail-scroll");
    if (!reader) return;
    let active = true;
    let previousTop = reader.scrollTop;
    let touchY = 0;
    const request = (load: HistoryPage["load"]) => {
      busy.current = true;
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
        const form = document.getElementById(
          questionAnchor(jump.questionItemId),
        );
        if (form && region.current?.contains(form)) {
          focusQuestion(reader, form);
          initialDone.current = true;
          stop();
          return;
        }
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
      if (busy.current || failure || !ready) return;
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
    stop,
    hasEarlierTurns,
    error,
  ]);

  async function retry() {
    if (busy.current) return;
    busy.current = true;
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

  return (
    <div className="history-pagination">
      {failure ? (
        <span role="alert" title={failure}>
          更早对话加载失败{" "}
          <button onClick={() => void retry()} disabled={loading}>
            重试
          </button>
        </span>
      ) : loading || !ready ? (
        <span role="status">
          <span className="history-loading-icon" aria-hidden="true">
            ◌
          </span>{" "}
          正在载入更早对话…
        </span>
      ) : !more ? (
        <span>已到对话起点</span>
      ) : null}
    </div>
  );
}
