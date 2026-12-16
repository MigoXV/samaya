import type { ReactNode } from "react";
import { HistoryBlock } from "./HistoryWindow";

export function windowHistory<T>(
  rows: T[],
  key: (row: T) => string,
  render: (row: T, index: number) => ReactNode,
  keep: (row: T) => boolean = () => false,
) {
  if (rows.length <= 80 || typeof IntersectionObserver === "undefined")
    return rows.map(render);
  // Group from the newest end so prepending a page preserves existing blocks.
  const blocks: ReactNode[] = [];
  for (let end = rows.length; end > 0; end -= 20) {
    const start = Math.max(0, end - 20);
    const part = rows.slice(start, end);
    const content = () => part.map((row, i) => render(row, start + i));
    blocks.push(
      part.some(keep) ? (
        content()
      ) : (
        <HistoryBlock
          key={key(part[part.length - 1])}
          estimate={part.length * 72}
        >
          {content}
        </HistoryBlock>
      ),
    );
  }
  return blocks.reverse();
}
