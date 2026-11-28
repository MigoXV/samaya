import { Fragment, useMemo } from "react";
import { PlatformLink } from "./PlatformLink";
import { inlineLinks } from "./link-boundaries";

export function InlineLinks({ text }: { text: string }) {
  const links = useMemo(() => inlineLinks(text), [text]);
  const parts = [];
  let from = 0;
  for (const { start, end, href, label } of links) {
    parts.push(
      <Fragment key={start}>
        {text.slice(from, start)}
        <PlatformLink href={href}>{label ?? href}</PlatformLink>
      </Fragment>,
    );
    from = end;
  }
  return (
    <>
      {parts}
      {text.slice(from)}
    </>
  );
}
