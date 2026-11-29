import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { CopyButton } from "./CopyButton";

// Mermaid shares its configuration across diagrams.
let renderQueue = Promise.resolve();

function resolvedTheme() {
  return window.samayaTheme.getSnapshot().resolved;
}

export function MermaidDiagram({ source }: { source: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const theme = useSyncExternalStore(
    window.samayaTheme.subscribe,
    resolvedTheme,
  );
  const [view, setView] = useState<"diagram" | "source">();
  const [result, setResult] = useState<{
    source: string;
    theme: typeof theme;
    url?: string;
    error?: boolean;
  }>();
  useEffect(() => {
    let active = true;
    renderQueue = renderQueue.then(async () => {
      try {
        if (!active) return;
        const { default: mermaid } = await import("mermaid");
        if (!active) return;
        const styles = getComputedStyle(document.documentElement);
        const token = (name: string) =>
          styles.getPropertyValue(`--${name}`).trim();
        const background = token("surface-subtle");
        const text = token("text-primary");
        const line = token("text-secondary");
        const surface = token("surface");
        const accent = token("accent-strong");
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: theme === "abyssus",
            background,
            primaryColor: surface,
            secondaryColor: token("selected"),
            tertiaryColor: background,
            primaryBorderColor: line,
            primaryTextColor: text,
            secondaryTextColor: text,
            tertiaryTextColor: text,
            lineColor: line,
            arrowheadColor: line,
            edgeLabelBackground: background,
            actorLineColor: line,
            signalColor: accent,
            signalTextColor: text,
            noteBkgColor: token("selected"),
            noteBorderColor: line,
            noteTextColor: text,
            fontFamily: styles.fontFamily,
          },
          suppressErrorRendering: true,
          htmlLabels: false,
        });
        const { svg } = await mermaid.render(`diagram${id}`, source);
        if (active)
          setResult({
            source,
            theme,
            url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
          });
      } catch {
        if (active) setResult({ source, theme, error: true });
      }
    });
    return () => {
      active = false;
    };
  }, [id, source, theme]);
  const current =
    result?.source === source && result.theme === theme ? result : undefined;
  const showSource =
    (view ?? (current?.error ? "source" : "diagram")) === "source";
  return (
    <div className="markdown-code-block mermaid-preview">
      <div className="code-block-toolbar">
        <span className="code-block-language">mermaid</span>
        <div className="mermaid-actions">
          {showSource && (
            <CopyButton label="复制代码" showLabel getText={() => source} />
          )}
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
        </div>
      </div>
      {current?.error && (
        <p className="mermaid-status" role="status">
          图表暂时无法渲染，请查看源码。
        </p>
      )}
      {showSource ? (
        <pre tabIndex={0} aria-label="代码">
          <code className="language-mermaid">{source}</code>
        </pre>
      ) : current?.url ? (
        <img
          src={current.url}
          alt="Mermaid 图表"
          style={{ maxWidth: "100%", height: "auto" }}
        />
      ) : (
        !current?.error && (
          <p className="mermaid-status" role="status">
            正在生成图表…
          </p>
        )
      )}
    </div>
  );
}
