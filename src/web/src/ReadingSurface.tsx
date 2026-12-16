import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";

// Position is local to one workspace visit; entering a conversation starts at its tail.
const positions = new Map<string, number>();
export function ReadingSurface({
  tid,
  tab,
  visit,
  children,
}: {
  tid: string;
  tab: string;
  visit: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(false);
  const [away, setAway] = useState(false);
  const [above, setAbove] = useState(false);
  const navigate = useRef<(start: boolean) => void>(() => {});
  useLayoutEffect(() => {
    const el = ref.current!;
    const key = `${visit}:${tid}:${tab}`;
    const target = positions.get(key) ?? (tab === "work" ? Infinity : 0);
    let restoring = Number.isFinite(target);
    let prepend: { top: number; height: number } | null = null;
    let anchor: { node: HTMLElement; y: number } | null = null;
    let frame = 0;
    let pinnedTop: number | undefined;
    follow.current = target === Infinity;
    // Reserve just enough room below the submitted bubble to put its top
    // at 24px. The reserve lives outside the measured history and shrinks
    // as the reply grows. Native acknowledgement transfers the same anchor.
    const space = el.lastElementChild as HTMLElement;
    let sent: { operationId: string; itemId?: string } | undefined;
    const reserve = () => {
      // The work tab can mount after submission, or recover a pending draft on reload.
      if (!sent) {
        const row = Array.from(
          el.querySelectorAll<HTMLElement>("[data-outgoing]"),
        ).at(-1);
        if (!row?.dataset.outgoing) return;
        sent = { operationId: row.dataset.outgoing };
        restoring = false;
        follow.current = true;
      }
      const selector = sent.itemId
        ? '[data-item-id="' + CSS.escape(sent.itemId) + '"]'
        : '[data-outgoing="' + CSS.escape(sent.operationId) + '"]';
      const group = el.querySelector<HTMLElement>(selector);
      const message =
        group?.querySelector(
          ".user-message-files, .user-message-images, .message.user",
        ) ?? group;
      const height =
        message && message.getClientRects().length
          ? Math.max(
              0,
              el.clientHeight -
                parseFloat(getComputedStyle(el).paddingBottom) -
                24 -
                (space.getBoundingClientRect().top -
                  message.getBoundingClientRect().top),
            )
          : 0;
      if (space.style.height !== height + "px")
        space.style.height = height + "px";
      // Once the native reply fills the viewport, normal tail following
      // takes over. Avoid remeasuring the original bubble on every delta.
      if (sent.itemId && message && height === 0) sent = undefined;
    };
    const distance = () =>
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    const startSelector = "[data-reply-start]";
    const updateButton = () => {
      const reading = tab === "work" && !el.querySelector(".question-window");
      setAway(reading && distance() > el.clientHeight);
      const start =
        reading && !el.querySelector("[data-outgoing]")
          ? el.querySelector(startSelector)
          : null;
      const end = start && el.querySelector("[data-reply-end]");
      const top = start?.getBoundingClientRect().top ?? 0;
      setAbove(
        !!end &&
          end.getBoundingClientRect().bottom - top > el.clientHeight &&
          top < el.getBoundingClientRect().top - 1,
      );
    };
    const captureAnchor = () => {
      const top = el.getBoundingClientRect().top;
      // Native item boundaries remain stable when a prepended reply takes the author label.
      const candidates = [
        ...el.querySelectorAll<HTMLElement>("[data-item-id]:has(> .message)"),
        ...el.querySelectorAll<HTMLElement>(
          ".work-summary, .conversation-time, .turn-divider",
        ),
      ];
      const node = candidates.find((n) => {
        const rect = n.getBoundingClientRect();
        return (
          rect.height > 0 &&
          rect.bottom > top + 24 &&
          rect.top < top + el.clientHeight
        );
      });
      anchor = node
        ? { node, y: node.getBoundingClientRect().top - top }
        : null;
    };
    const restore = () => {
      reserve();
      if (prepend) {
        if (anchor?.node.isConnected) {
          el.scrollTop +=
            anchor.node.getBoundingClientRect().top -
            el.getBoundingClientRect().top -
            anchor.y;
        } else el.scrollTop = prepend.top + el.scrollHeight - prepend.height;
        prepend = null;
      } else if (follow.current) {
        if (distance() > 0.5) el.scrollTop = el.scrollHeight;
        pinnedTop = el.scrollTop;
      } else if (restoring) {
        el.scrollTop = target;
        if (el.scrollHeight - el.clientHeight >= target) restoring = false;
      } else if (anchor?.node.isConnected) {
        el.scrollTop +=
          anchor.node.getBoundingClientRect().top -
          el.getBoundingClientRect().top -
          anchor.y;
      }
      if (!follow.current && !restoring) captureAnchor();
      updateButton();
    };
    const interact = () => {
      restoring = false;
      follow.current = false;
      captureAnchor();
    };
    const wheel = (e: WheelEvent) => {
      if (e.deltaY < 0) interact();
    };
    const keydown = (e: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(e.key)) interact();
    };
    const scroll = () => {
      if (!restoring && !prepend) {
        // A send receipt or question count can shrink the viewport before
        // the scroll event from our own jump arrives. The reader hasn't moved.
        if (follow.current && el.scrollTop === pinnedTop && distance() > 32) {
          restore();
          return;
        }
        follow.current = distance() <= 32;
        pinnedTop = follow.current ? el.scrollTop : undefined;
        positions.set(key, follow.current ? Infinity : el.scrollTop);
        if (!follow.current) captureAnchor();
      }
      updateButton();
    };
    const preserve = () => {
      // Backfilling a short first page is not a request to leave the tail.
      if (follow.current || restoring) return;
      interact();
      prepend = { top: el.scrollTop, height: el.scrollHeight };
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // A concurrent React commit may land after this frame. Keep the capture until content changes.
        if (prepend && el.scrollHeight !== prepend.height) restore();
      });
    };
    const resizeMessage = (event: Event) => {
      interact();
      const node = (event as CustomEvent<HTMLElement>).detail;
      anchor = {
        node,
        y: Math.max(
          0,
          node.getBoundingClientRect().top - el.getBoundingClientRect().top,
        ),
      };
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(restore);
    };
    navigate.current = (start) => {
      cancelAnimationFrame(frame);
      prepend = null;
      if (start) {
        const node = el.querySelector<HTMLElement>(startSelector);
        if (!node) return;
        interact();
        anchor = { node, y: 24 };
        restore();
        positions.set(key, el.scrollTop);
        return;
      }
      anchor = null;
      restoring = false;
      follow.current = true;
      positions.set(key, Infinity);
      restore();
    };
    const queued = (event: Event) => {
      const { threadId, operationId } = (event as CustomEvent).detail;
      if (tab !== "work" || threadId !== tid) return;
      sent = { operationId };
      cancelAnimationFrame(frame);
      prepend = anchor = null;
      restoring = false;
      follow.current = true;
      positions.set(key, Infinity);
    };
    const matched = (event: Event) => {
      const { threadId, operationId, itemId } = (event as CustomEvent).detail;
      if (sent && threadId === tid && sent.operationId === operationId)
        sent.itemId = itemId;
    };
    const followSubmission = (event: Event) => {
      if (tab === "work" && (event as CustomEvent<string>).detail === tid)
        navigate.current(false);
    };
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(el.firstElementChild!);
    observer.observe(el);
    // React can append a progress row after this frame's resize pass.
    // Pin in the mutation microtask too, before a one-row gap can paint.
    const mutations = new MutationObserver(restore);
    mutations.observe(el.firstElementChild!, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    el.addEventListener("scroll", scroll);
    el.addEventListener("wheel", wheel, { passive: true });
    el.addEventListener("touchstart", interact, { passive: true });
    el.addEventListener("pointerdown", interact);
    el.addEventListener("keydown", keydown);
    el.addEventListener("samaya:prepend-history", preserve);
    el.addEventListener("samaya:resize-message", resizeMessage);
    window.addEventListener("samaya:input-queued", queued);
    window.addEventListener("samaya:input-matched", matched);
    window.addEventListener("samaya:follow-thread", followSubmission);
    return () => {
      positions.set(key, follow.current ? Infinity : el.scrollTop);
      cancelAnimationFrame(frame);
      observer.disconnect();
      mutations.disconnect();
      el.removeEventListener("scroll", scroll);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("touchstart", interact);
      el.removeEventListener("pointerdown", interact);
      el.removeEventListener("keydown", keydown);
      el.removeEventListener("samaya:prepend-history", preserve);
      el.removeEventListener("samaya:resize-message", resizeMessage);
      window.removeEventListener("samaya:input-queued", queued);
      window.removeEventListener("samaya:input-matched", matched);
      window.removeEventListener("samaya:follow-thread", followSubmission);
      if (positions.size > 100)
        positions.delete(positions.keys().next().value!);
    };
  }, [tid, tab, visit]);
  return (
    <div className="reading-surface">
      <div
        className="detail-scroll"
        ref={ref}
        tabIndex={0}
        aria-label="任务阅读区"
      >
        <div className="reading-content">{children}</div>
        <div aria-hidden="true" className="reply-space" />
      </div>
      {(away || above) && (
        <div className="reader-jumps" role="group" aria-label="对话阅读导航">
          {above && (
            <button
              type="button"
              aria-label="回到回复开头"
              title="回到回复开头"
              onClick={() => navigate.current(true)}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          )}
          {away && (
            <button
              type="button"
              className="jump-latest"
              aria-label="返回最新消息"
              title="返回最新消息"
              onClick={() => navigate.current(false)}
            >
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
