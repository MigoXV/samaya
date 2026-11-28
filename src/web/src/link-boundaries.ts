import remarkParse from "remark-parse";
import { unified } from "unified";

// Bare URLs have no explicit boundary. Treat adjacent prose/Markdown as text;
// explicit [labels](destinations) and <autolinks> retain their authored URL.
export function bareUrlEnd(value: string): number {
  const boundary = value.search(
    /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]|\*\*/u,
  );
  let end = boundary < 0 ? value.length : boundary;
  while (end && /[.,;:!?*]/.test(value[end - 1])) end--;
  for (const [open, close] of [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ]) {
    while (
      value[end - 1] === close &&
      value.slice(0, end).split(close).length >
        value.slice(0, end).split(open).length
    )
      end--;
  }
  return end;
}

export function platformName(href: string): "Figma" | "GitHub" | undefined {
  try {
    const url = new URL(href);
    if (!["http:", "https:"].includes(url.protocol)) return;
    if (["figma.com", "www.figma.com"].includes(url.hostname)) return "Figma";
    if (["github.com", "www.github.com"].includes(url.hostname))
      return "GitHub";
  } catch {
    /* Incomplete URLs remain editable plain text. */
  }
}

const markdown = unified().use(remarkParse).freeze();
const webUrl = /^https?:\/\//i;

type InlineLink = {
  start: number;
  end: number;
  href: string;
  label?: string;
};

type MarkdownNode = {
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

function linkLabel(node: MarkdownNode): string {
  return node.value ?? node.alt ?? node.children?.map(linkLabel).join("") ?? "";
}

export function inlineLinks(text: string): InlineLink[] {
  if (!/https?:\/\//i.test(text)) return [];
  const links: InlineLink[] = [];
  let cursor = 0;

  function scanBare(end: number) {
    for (const match of text
      .slice(cursor, end)
      .matchAll(/https?:\/\/[^\s<>`]+/gi)) {
      const href = match[0].slice(0, bareUrlEnd(match[0]));
      const start = cursor + match.index;
      if (href) links.push({ start, end: start + href.length, href });
    }
  }

  function visit(node: MarkdownNode) {
    // Use source offsets so the editor can keep the original text verbatim.
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "link" && text[start] === "[") {
      scanBare(start);
      const label = linkLabel(node).trim();
      if (label && node.url && webUrl.test(node.url)) {
        links.push({ start, end, href: node.url, label });
      }
      cursor = end;
      return;
    }
    if (
      ["code", "inlineCode", "image", "html", "definition"].includes(node.type)
    ) {
      scanBare(start);
      cursor = end;
      return;
    }
    node.children?.forEach(visit);
  }

  markdown.parse(text).children.forEach(visit);
  scanBare(text.length);
  return links;
}

export function remarkLinkBoundaries() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value);
    function visit(parent: MarkdownNode) {
      if (!parent.children) return;
      parent.children = parent.children.flatMap((node): MarkdownNode[] => {
        if (
          node.type === "link" &&
          node.url &&
          /^https?:\/\//i.test(node.url)
        ) {
          const raw = source.slice(
            node.position?.start.offset,
            node.position?.end.offset,
          );
          if (
            raw === node.url &&
            node.children?.length === 1 &&
            node.children[0].type === "text"
          ) {
            const end = bareUrlEnd(node.url);
            if (end < node.url.length) {
              const tail = node.url.slice(end);
              node.url = node.url.slice(0, end);
              node.children[0].value = node.url;
              return end
                ? [node, { type: "text", value: tail }]
                : [{ type: "text", value: raw }];
            }
          }
        }
        if (node.type !== "link") visit(node);
        return [node];
      });
    }
    visit(tree);
  };
}
