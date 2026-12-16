import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Maximize2 } from "lucide-react";
import { CopyButton } from "./CopyButton";
import { renderDiagram, type DiagramImage } from "./mermaid-render";
import { MermaidViewer } from "./MermaidViewer";
import "./mermaid.css";

function resolvedTheme() {
  return window.samayaTheme.getSnapshot().resolved;
}

export function MermaidDiagram({ source }: { source: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const theme = useSyncExternalStore(
    window.samayaTheme.subscribe,
    resolvedTheme,
  );
  const [expandedSource, setExpandedSource] = useState<string>();
  const [view, setView] = useState<"diagram" | "source">();
  const [result, setResult] = useState<{
    source: string;
    theme: typeof theme;
    image?: DiagramImage;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      renderDiagram(
        id,
        source,
        theme === "abyssus",
        controller.signal,
        (image) => setResult({ source, theme, image }),
      );
    }, 80);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, source, theme]);

  const pending = result?.source !== source || result.theme !== theme;
  const error = !pending && !result.image;
  const showSource = view === "source" || (error && !view);
  // Keep the previous frame in place while Mermaid redraws the same block.
  const image = result?.image;
  const canExpand = image && result.source === source;

  return (
    <div className="markdown-code-block mermaid-preview">
      <div className="code-block-toolbar">
        <span className="code-block-language">Mermaid</span>
        <div className="mermaid-actions">
          <div
            className="mermaid-view-switch"
            role="group"
            aria-label="Mermaid 显示方式"
          >
            <button
              type="button"
              aria-pressed={!showSource}
              onClick={() => setView("diagram")}
            >
              图表
            </button>
            <button
              type="button"
              aria-pressed={showSource}
              onClick={() => setView("source")}
            >
              源码
            </button>
          </div>
          {showSource ? (
            <CopyButton label="复制代码" getText={() => source} />
          ) : (
            <button
              type="button"
              className="mermaid-expand"
              aria-label="放大图表"
              aria-haspopup="dialog"
              onClick={() => setExpandedSource(source)}
              title="放大图表"
              disabled={!canExpand}
            >
              <Maximize2 size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {error && (
        <p className="mermaid-status" role="status">
          图表暂时无法渲染，请查看源码。
        </p>
      )}
      {showSource ? (
        <pre tabIndex={0} aria-label="代码">
          <code className="language-mermaid">{source}</code>
        </pre>
      ) : image ? (
        <button
          type="button"
          className="mermaid-thumbnail"
          aria-label="查看大图"
          aria-haspopup="dialog"
          onClick={() => setExpandedSource(source)}
          aria-busy={pending}
          disabled={!canExpand}
          style={{
            width: `min(100%, ${image.width}px, calc(min(480px, 55dvh) * ${image.width / image.height}))`,
            aspectRatio: `${image.width} / ${image.height}`,
          }}
        >
          <img src={image.url} alt="Mermaid 图表" draggable={false} />
        </button>
      ) : (
        !error && (
          <p className="mermaid-status" role="status">
            正在生成图表…
          </p>
        )
      )}
      {expandedSource === source && canExpand && (
        <MermaidViewer
          image={image}
          close={() => setExpandedSource(undefined)}
        />
      )}
    </div>
  );
}
