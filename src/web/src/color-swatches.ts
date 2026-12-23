import type { ExtraProps } from "react-markdown";

type Element = NonNullable<ExtraProps["node"]>;
type Children = Element["children"];

// Only validated hex literals can reach the style property. Keep the source
// text untouched for selection, screen readers and Markdown copy.
function swatch(value: string, code?: Element): Element {
  return {
    type: "element",
    tagName: "span",
    properties: { className: ["color-swatch"], style: `--swatch: ${value}` },
    children: code ? [code] : [{ type: "text", value }],
  };
}

function decorate(parent: { children: Children }) {
  parent.children = parent.children.flatMap((node): Children => {
    if (node.type === "element") {
      if (node.tagName === "code") {
        const [text] = node.children;
        if (
          !node.properties.className &&
          node.children.length === 1 &&
          text?.type === "text" &&
          /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(text.value)
        )
          return [swatch(text.value, node)];
      } else if (!["pre", "a", "math"].includes(node.tagName)) decorate(node);
      return [node];
    }
    if (node.type !== "text" || !node.value.includes("#")) return [node];
    // Short bare numbers often refer to issues. Require full hex in prose.
    const parts: Children = [];
    let start = 0;
    for (const match of node.value.matchAll(
      /(?<![\w/#])#[\da-f]{6}(?:[\da-f]{2})?(?!\w)/gi,
    )) {
      if (start < match.index)
        parts.push({
          type: "text",
          value: node.value.slice(start, match.index),
        });
      parts.push(swatch(match[0]));
      start = match.index + match[0].length;
    }
    if (!start) return [node];
    if (start < node.value.length)
      parts.push({ type: "text", value: node.value.slice(start) });
    return parts;
  });
}

export function rehypeColorSwatches() {
  return decorate;
}
