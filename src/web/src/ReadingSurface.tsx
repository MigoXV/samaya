import { useLayoutEffect, useRef, useState } from "react";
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
    const distance = () =>
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    const updateButton = () =>
      setAway(distance() > Math.max(1200, el.clientHeight * 2));
    const captureAnchor = () => {
      const top = el.getBoundingClientRect().top;
      // Native item boundaries remain stable when a prepended reply takes the author label.
      const candidates = [
        ...el.querySelectorAll<HTMLElement>(
          "[data-item-id]:has(> .message)",
        ),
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
      if (prepend) {
        if (anchor?.node.isConnected) {
          el.scrollTop +=
            anchor.node.getBoundingClientRect().top -
            el.getBoundingClientRect().top -
            anchor.y;
        } else el.scrollTop = prepend.top + el.scrollHeight - prepend.height;
        prepend = null;
      } else if (follow.current) {
        el.scrollTop = el.scrollHeight;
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
    const followSubmission = (event: Event) => {
      if (tab !== "work" || (event as CustomEvent<string>).detail !== tid)
        return;
      prepend = null;
      anchor = null;
      restoring = false;
      follow.current = true;
      positions.set(key, Infinity);
      restore();
    };
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(el.firstElementChild!);
    observer.observe(el);
    // Restore after the content commit, before its resulting scroll event can replace the anchor.
    const mutations = new MutationObserver(() => {
      if (!follow.current) restore();
    });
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
      </div>
      {away && (
        <button
          className="jump-latest"
          onClick={() => {
            follow.current = true;
            ref.current!.scrollTop = ref.current!.scrollHeight;
            setAway(false);
          }}
        >
          返回最新消息
        </button>
      )}
    </div>
  );
}
