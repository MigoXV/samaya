import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import type {
  ComponentProps,
  KeyboardEvent,
  ClipboardEvent,
  SyntheticEvent,
} from "react";
import { inlineLinks, platformName } from "./link-boundaries";

const sourceLinkSelector = "[data-editor-link]";

function sourceLink(node: Node): HTMLElement | null {
  const element = node instanceof HTMLElement ? node : node.parentElement;
  return element?.closest<HTMLElement>(sourceLinkSelector) ?? null;
}

// Keep the composer's existing selection/focus API at this boundary. The visible
// editor exposes the original text to selection, clipboard and submission.
export const ComposerEditor = forwardRef<
  HTMLTextAreaElement,
  Omit<ComponentProps<"textarea">, "onChange"> & {
    onValueChange: (text: string, caret: number) => void;
  }
>(function ComposerEditor(props, ref) {
  const root = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const sourceLinkStart = useRef<number | null>(null);
  const latest = useRef(props);
  const history = useRef([
    { text: String(props.value ?? ""), start: 0, end: 0 },
  ]);
  const historyIndex = useRef(0);
  latest.current = props;
  function plain(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
    if (node instanceof HTMLElement) {
      if (node.dataset.editorLink !== undefined) return node.dataset.editorLink;
      if (node.tagName === "BR") return node.dataset.editorSentinel ? "" : "\n";
    }
    let text = "";
    for (const child of node.childNodes) {
      if (
        child instanceof HTMLElement &&
        /^(DIV|P)$/.test(child.tagName) &&
        text &&
        !text.endsWith("\n")
      )
        text += "\n";
      text += plain(child);
    }
    return text;
  }
  function value() {
    return root.current ? plain(root.current) : "";
  }
  function offsets() {
    const el = root.current!,
      selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      !el.contains(selection.anchorNode) ||
      !el.contains(selection.focusNode)
    )
      return [value().length, value().length];
    const r = selection.getRangeAt(0).cloneRange(),
      before = document.createRange();
    // A rendered link occupies one slot in the DOM but retains a full source range.
    const firstLink = sourceLink(r.startContainer);
    const lastLink = sourceLink(r.endContainer);
    if (r.collapsed && firstLink) {
      if (r.startOffset === 0) r.setStartBefore(firstLink);
      else r.setStartAfter(firstLink);
      r.collapse(true);
    } else {
      if (firstLink) r.setStartBefore(firstLink);
      if (lastLink) r.setEndAfter(lastLink);
    }
    before.selectNodeContents(el);
    before.setEnd(r.startContainer, r.startOffset);
    const start = plain(before.cloneContents()).length;
    return [start, start + plain(r.cloneContents()).length];
  }
  function select(start: number, end = start) {
    const el = root.current!;
    const walker = document.createTreeWalker(
      el,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      (node) => {
        const link = sourceLink(node);
        if (link)
          return link === node
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        return node.nodeType === Node.TEXT_NODE
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    );
    const locate = (offset: number): [Node, number] => {
      walker.currentNode = el;
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (node instanceof HTMLElement) {
          const length = node.dataset.editorLink!.length;
          if (offset <= length) {
            const index = Array.from(el.childNodes).indexOf(node);
            return [el, index + (offset > 0 ? 1 : 0)];
          }
          offset -= length;
          continue;
        }
        const length = node.textContent?.length || 0;
        if (offset <= length) return [node, offset];
        offset -= length;
      }
      return [el, el.childNodes.length];
    };
    const range = document.createRange();
    range.setStart(...locate(start));
    range.setEnd(...locate(end));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  function decorate(text: string) {
    const el = root.current!,
      active = document.activeElement === el;
    const [start, end] = offsets();
    const fragment = document.createDocumentFragment();
    let from = 0;
    for (const link of inlineLinks(text)) {
      const { href, label } = link;
      const platform = platformName(href);
      if ((!label && !platform) || link.start === sourceLinkStart.current)
        continue;
      fragment.append(document.createTextNode(text.slice(from, link.start)));
      const span = document.createElement("span");
      span.className = "composer-inline-link";
      if (platform) span.dataset.platform = platform.toLowerCase();
      span.dataset.href = href;
      if (label) {
        span.dataset.editorLink = text.slice(link.start, link.end);
        span.contentEditable = "false";
        span.title = href;
      }
      // The CSS pseudo-element is visual only, so selection and copy stay plain text.
      const leading = document.createElement("span");
      leading.className = "composer-link-leading";
      const visible = label ?? href;
      leading.textContent = visible.slice(0, 8);
      span.append(leading, document.createTextNode(visible.slice(8)));
      fragment.append(span);
      from = link.end;
    }
    fragment.append(document.createTextNode(text.slice(from)));
    // A terminal newline needs a final line box for the native caret. The BR
    // contributes no text and therefore never enters the submitted value.
    if (text.endsWith("\n")) {
      const sentinel = document.createElement("br");
      sentinel.dataset.editorSentinel = "true";
      fragment.append(sentinel);
    }
    el.replaceChildren(fragment);
    if (active)
      select(Math.min(start, text.length), Math.min(end, text.length));
  }
  function change() {
    const text = value();
    const [start, end] = offsets();
    if (!composing.current) {
      if (history.current[historyIndex.current].text !== text) {
        history.current.splice(historyIndex.current + 1);
        history.current.push({ text, start, end });
        if (history.current.length > 100) history.current.shift();
        historyIndex.current = history.current.length - 1;
      }
      decorate(text);
    }
    latest.current.onValueChange(text, start);
    const editor = root.current;
    if (
      editor &&
      document.activeElement === editor &&
      start === text.length &&
      end === start
    )
      editor.scrollTop = editor.scrollHeight;
  }
  function undo(event: SyntheticEvent, redo = false) {
    event.preventDefault();
    historyIndex.current = Math.max(
      0,
      Math.min(
        history.current.length - 1,
        historyIndex.current + (redo ? 1 : -1),
      ),
    );
    const snapshot = history.current[historyIndex.current];
    decorate(snapshot.text);
    select(snapshot.start, snapshot.end);
    latest.current.onValueChange(snapshot.text, snapshot.start);
  }
  function insertText(text: string) {
    const [start, end] = offsets();
    Object.assign(history.current[historyIndex.current], { start, end });
    root.current!.textContent =
      value().slice(0, start) + text + value().slice(end);
    select(start + text.length);
    change();
  }
  useImperativeHandle(ref, () => {
    const el = root.current!;
    Object.defineProperties(el, {
      value: { configurable: true, get: value },
      selectionStart: { configurable: true, get: () => offsets()[0] },
      selectionEnd: { configurable: true, get: () => offsets()[1] },
    });
    Object.assign(el, {
      setSelectionRange: select,
      select: () => select(0, value().length),
    });
    return el as unknown as HTMLTextAreaElement;
  });
  useLayoutEffect(() => {
    const text = String(props.value ?? "");
    if (!composing.current && text !== value()) {
      sourceLinkStart.current = null;
      decorate(text);
      history.current = [{ text, start: text.length, end: text.length }];
      historyIndex.current = 0;
    }
  });
  return (
    <div
      ref={root}
      role="textbox"
      aria-multiline="true"
      aria-label={props["aria-label"]}
      aria-autocomplete={props["aria-autocomplete"]}
      aria-haspopup={props["aria-haspopup"]}
      aria-controls={props["aria-controls"]}
      aria-activedescendant={props["aria-activedescendant"]}
      aria-disabled={props.disabled || undefined}
      enterKeyHint={props.enterKeyHint}
      data-placeholder={props.placeholder}
      className="composer-editor"
      contentEditable={!props.disabled}
      suppressContentEditableWarning
      onInput={change}
      onBeforeInput={(event) => {
        const type = (event.nativeEvent as InputEvent).inputType;
        if (type === "historyUndo" || type === "historyRedo") {
          undo(event, type === "historyRedo");
          return;
        }
        const [start, end] = offsets();
        Object.assign(history.current[historyIndex.current], { start, end });
      }}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
        change();
      }}
      onDoubleClick={(event) => {
        const target = event.target;
        if (!(target instanceof Node)) return;
        const link = sourceLink(target);
        if (!link) return;
        const before = document.createRange();
        before.selectNodeContents(event.currentTarget);
        before.setEndBefore(link);
        const start = plain(before.cloneContents()).length;
        const end = start + link.dataset.editorLink!.length;
        sourceLinkStart.current = start;
        decorate(value());
        select(start, end);
      }}
      onBlur={() => {
        if (sourceLinkStart.current === null) return;
        sourceLinkStart.current = null;
        decorate(value());
      }}
      onSelect={(event) =>
        props.onSelect?.(
          event as unknown as SyntheticEvent<HTMLTextAreaElement>,
        )
      }
      onKeyDown={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "z" &&
          !event.nativeEvent.isComposing
        ) {
          undo(event, event.shiftKey);
          return;
        }
        props.onKeyDown?.(
          event as unknown as KeyboardEvent<HTMLTextAreaElement>,
        );
        if (
          !event.defaultPrevented &&
          event.key === "Enter" &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          insertText("\n");
        }
      }}
      onPaste={(event) => {
        props.onPaste?.(
          event as unknown as ClipboardEvent<HTMLTextAreaElement>,
        );
        if (
          !event.defaultPrevented &&
          event.clipboardData.getData("text/plain")
        ) {
          event.preventDefault();
          insertText(event.clipboardData.getData("text/plain"));
        }
      }}
      onCopy={(event) => {
        const [start, end] = offsets();
        if (start !== end) {
          event.preventDefault();
          event.clipboardData.setData("text/plain", value().slice(start, end));
        }
      }}
      onCut={(event) => {
        const [start, end] = offsets();
        if (start === end) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", value().slice(start, end));
        insertText("");
      }}
    />
  );
});
