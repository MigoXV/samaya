import type { MermaidConfig } from "mermaid";

function diagramConfig(dark: boolean, source: string): MermaidConfig {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue(`--${name}`).trim();
  const background = token("bg-primary");
  const text = token("text-primary");
  const line = token("text-secondary");
  const border = token("border-strong");
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    htmlLabels: false,
    theme: "base",
    look: "classic",
    // ELK fixes its base gap at 40px. Dagre honors the flowchart spacing.
    ...(/^\s*(?:flowchart|graph)\s/m.test(source) && { layout: "dagre" }),
    fontFamily: styles.fontFamily,
    themeVariables: {
      darkMode: dark,
      background,
      fontFamily: styles.fontFamily,
      fontSize: "14px",
      dropShadow: "none",
      primaryColor: token("surface-subtle"),
      secondaryColor: token("selected"),
      tertiaryColor: background,
      primaryBorderColor: border,
      primaryTextColor: text,
      secondaryTextColor: text,
      tertiaryTextColor: text,
      lineColor: line,
      arrowheadColor: line,
      edgeLabelBackground: background,
      clusterBkg: token("bg-secondary"),
      clusterBorder: token("border"),
      actorLineColor: line,
      signalColor: token("accent-strong"),
      signalTextColor: text,
      noteBkgColor: token("selected"),
      noteBorderColor: border,
      noteTextColor: text,
    },
    flowchart: {
      useMaxWidth: false,
      minNodeWidth: 32,
      wrappingWidth: 200,
      padding: 8,
      nodeSpacing: 20,
      rankSpacing: 28,
      curve: "rounded",
    },
    themeCSS: `
      .node rect.label-container:not([rx]), .node rect.label-container[rx="0"] {
        rx: 6px;
        ry: 6px;
      }
      .flowchart-link { stroke-width: 1px; }
    `,
  };
}

export type DiagramImage = { url: string; width: number; height: number };

// Mermaid's responsive SVGs use width="100%". An external <img> can then
// expand a narrow diagram to fill the entire message, ignoring its max-width.
function imageFromSvg(svg: string): DiagramImage {
  const root = new DOMParser().parseFromString(
    svg,
    "image/svg+xml",
  ).documentElement;
  if (!(root instanceof SVGSVGElement)) throw new Error("Invalid diagram");
  const box = root.viewBox.baseVal;
  const width = box.width || parseFloat(root.getAttribute("width") ?? "");
  const height = box.height || parseFloat(root.getAttribute("height") ?? "");
  if (![width, height].every((n) => Number.isFinite(n) && n > 0))
    throw new Error("Invalid diagram size");
  return {
    width,
    height,
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  };
}

// Initialization mutates shared state. Keep it paired with render even when
// multiple diagrams change theme or receive streaming updates together.
let renderQueue = Promise.resolve();

export function renderDiagram(
  id: string,
  source: string,
  dark: boolean,
  signal: AbortSignal,
  finish: (image?: DiagramImage) => void,
) {
  renderQueue = renderQueue.then(async () => {
    if (signal.aborted) return;
    try {
      const { default: mermaid } = await import("mermaid");
      if (signal.aborted) return;
      mermaid.initialize(diagramConfig(dark, source));
      const { svg } = await mermaid.render(`diagram${id}`, source);
      if (!signal.aborted) finish(imageFromSvg(svg));
    } catch {
      if (!signal.aborted) finish();
    }
  });
}
