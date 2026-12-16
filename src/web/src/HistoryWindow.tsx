import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

// Keep the measured footprint when a block is far outside the reader. A
// focused control or an inline question must remain addressable by its ID.
export function HistoryBlock({
  children,
  estimate,
}: {
  children: () => ReactNode;
  estimate: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(estimate);
  useLayoutEffect(() => {
    const el = ref.current!;
    const root = el.closest(".detail-scroll");
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setHeight(null);
        else if (!el.contains(document.activeElement) && el.offsetHeight)
          setHeight(el.offsetHeight);
      },
      { root, rootMargin: "1400px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      style={{ display: "flow-root", height: height ?? undefined }}
    >
      {height === null && children()}
    </div>
  );
}
