import { Minus, Plus, Scan } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./Modal";
import type { DiagramImage } from "./mermaid-render";

type Point = { x: number; y: number };
type View = Point & { scale: number };
type Size = { width: number; height: number };

const center = { x: 0, y: 0 };
const maxScale = 8;

function relativeToCenter(
  node: Element,
  { clientX, clientY }: MouseEvent | React.PointerEvent,
) {
  const rect = node.getBoundingClientRect();
  return {
    x: clientX - rect.left - rect.width / 2,
    y: clientY - rect.top - rect.height / 2,
  };
}

function fitScale(image: Size, area: Size) {
  return Math.min(
    maxScale,
    area.width / image.width,
    area.height / image.height,
  );
}

function bounded(view: View, area: Size, image: Size): View {
  const limit = (offset: number, size: number, available: number) => {
    const overflow = Math.max(0, (size * view.scale - available) / 2);
    return Math.max(-overflow, Math.min(overflow, offset));
  };
  return {
    x: limit(view.x, image.width, area.width),
    y: limit(view.y, image.height, area.height),
    scale: view.scale,
  };
}

// Coordinates are relative to the viewport center. With two pointers, follow
// the midpoint as well as the distance so a pinch can zoom and pan together.
function gesture(pointers: Map<number, Point>) {
  const [a, b] = pointers.values();
  if (!b) return { ...a, distance: 1 };
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

export function MermaidViewer({
  image,
  close,
}: {
  image: DiagramImage;
  close: () => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const [area, setArea] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<View | null>(null);
  const fit = fitScale(image, area);
  const minScale = Math.min(fit, 1);
  const current = bounded(view ?? { ...center, scale: fit }, area, image);

  function move(factor: number, from = center, to = from) {
    if (!fit) return;
    setView((previous) => {
      const old = bounded(previous ?? { ...center, scale: fit }, area, image);
      const scale = Math.min(maxScale, Math.max(minScale, old.scale * factor));
      const ratio = scale / old.scale;
      return bounded(
        {
          x: to.x - (from.x - old.x) * ratio,
          y: to.y - (from.y - old.y) * ratio,
          scale,
        },
        area,
        image,
      );
    });
  }

  const onWheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    move(Math.exp(-delta * 0.002), relativeToCenter(canvas.current!, event));
  });

  useEffect(() => {
    const node = canvas.current!;
    const observer = new ResizeObserver(([entry]) =>
      setArea(entry.contentRect),
    );
    observer.observe(node);
    const wheel = (event: WheelEvent) => onWheel(event);
    node.addEventListener("wheel", wheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", wheel);
      observer.disconnect();
    };
  }, []);

  return createPortal(
    <Modal title="图表预览" className="mermaid-viewer" close={close}>
      <div
        ref={canvas}
        className="mermaid-canvas"
        tabIndex={0}
        role="region"
        aria-label="图表，使用加减键缩放、方向键平移"
        onPointerDown={(event) => {
          if (event.button !== 0 || pointers.current.size >= 2) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          pointers.current.set(
            event.pointerId,
            relativeToCenter(event.currentTarget, event),
          );
        }}
        onPointerMove={(event) => {
          const active = pointers.current;
          if (!active.has(event.pointerId)) return;
          const previous = gesture(active);
          active.set(
            event.pointerId,
            relativeToCenter(event.currentTarget, event),
          );
          const next = gesture(active);
          move(next.distance / previous.distance, previous, next);
        }}
        onLostPointerCapture={(event) =>
          pointers.current.delete(event.pointerId)
        }
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          switch (event.key) {
            case "+":
            case "=":
              move(1.25);
              break;
            case "-":
              move(0.8);
              break;
            case "0":
              setView(null);
              break;
            case "1":
              setView({ ...center, scale: 1 });
              break;
            case "ArrowUp":
              move(1, center, { x: 0, y: 48 });
              break;
            case "ArrowDown":
              move(1, center, { x: 0, y: -48 });
              break;
            case "ArrowLeft":
              move(1, center, { x: 48, y: 0 });
              break;
            case "ArrowRight":
              move(1, center, { x: -48, y: 0 });
              break;
            default:
              return;
          }
          event.preventDefault();
        }}
      >
        <img
          alt="Mermaid 图表大图"
          src={image.url}
          draggable={false}
          style={{
            width: image.width * current.scale,
            height: image.height * current.scale,
            transform: `translate(-50%, -50%) translate(${current.x}px, ${current.y}px)`,
          }}
        />
      </div>
      <div className="mermaid-zoom" role="group" aria-label="图表缩放">
        <button
          type="button"
          className="quiet"
          title="缩小"
          aria-label="缩小"
          disabled={current.scale <= minScale}
          onClick={() => move(0.8)}
        >
          <Minus size={18} aria-hidden="true" />
        </button>
        <span>{Math.round(current.scale * 100)}%</span>
        <button
          type="button"
          className="quiet"
          title="放大"
          aria-label="放大"
          disabled={current.scale >= maxScale}
          onClick={() => move(1.25)}
        >
          <Plus size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="quiet"
          title="原始尺寸"
          aria-label="原始尺寸"
          onClick={() => setView({ ...center, scale: 1 })}
        >
          1:1
        </button>
        <button
          type="button"
          className="quiet"
          title="适应窗口"
          aria-label="适应窗口"
          onClick={() => setView(null)}
        >
          <Scan size={18} aria-hidden="true" />
        </button>
      </div>
    </Modal>,
    document.body,
  );
}
