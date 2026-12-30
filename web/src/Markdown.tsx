import { type ReactNode, useMemo } from "react";
import { MdTable, type TableSegment, tableAt } from "./MdTable.tsx";

// The markdown Claude writes in chat, drawn as structure: headings, lists, quotes, fenced code,
// tables, **bold** and `code`. Line based and small on purpose; anything it doesn't know stays
// as typed. Colors are the --md-* variables in index.css, one set per theme.

type Render = (text: string) => ReactNode;

type Block =
  | { kind: "text"; text: string; next: boolean }
  | { kind: "heading"; text: string; level: number }
  | { kind: "item"; text: string; marker: string; width: number; next: boolean }
  | { kind: "code"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "rule" }
  | { kind: "table"; table: TableSegment };

/** `left` is how far in it sits, in characters. `gap`: a blank line came before it. */
type Placed = Block & { left: number; gap: boolean };

const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
// A short bold line on its own is a section title too: "**Plan**".
const TITLE_RE = /^\*\*([^*]{1,60})\*\*:?\s*$/;
const RULE_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(\S.*)$/;
const QUOTE_RE = /^\s*>\s?/;
// "Next: ...", "**Next:** ...", "**Next step**: ..."
const NEXT_RE = /^\s*(?:\*\*)?next(?: steps?| up| action)?(?::|\*\*:)/i;

const indentOf = (line: string) => line.length - line.trimStart().length;

export function parseBlocks(source: string): Placed[] {
  const lines = source.split("\n");
  const out: Placed[] = [];
  // The list items we're inside of: where each one's marker was typed, and where its text is drawn.
  let open: { indent: number; text: number }[] = [];
  let gap = false;
  // The last block, while the next line may still belong to it.
  let running = null as { text: string } | null;

  const add = (block: Block, left: number) => {
    const placed = { ...block, left, gap: gap && out.length > 0 };
    out.push(placed);
    gap = false;
    running = placed.kind === "text" || placed.kind === "item" ? placed : null;
  };
  // Closes the items a line typed this far in is no longer part of, and says where it's drawn.
  const leftFor = (indent: number) => {
    open = open.filter((o) => o.indent < indent);
    return open.at(-1)?.text ?? 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      gap = true;
      running = null;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    // An info string with a backtick in it is inline code that starts the line, not a fence.
    if (fence && !(fence[2]!.startsWith("`") && fence[3]!.includes("`"))) {
      const pad = fence[1]!.length;
      const mark = fence[2]!;
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const close = lines[i]!.trim();
        if (close.length >= mark.length && close === mark[0]!.repeat(close.length)) break;
        // Only the fence's own indent comes off, so the code keeps its shape.
        body.push(lines[i]!.slice(Math.min(pad, indentOf(lines[i]!))));
      }
      add({ kind: "code", text: body.join("\n") }, leftFor(pad));
      continue;
    }

    const table = tableAt(lines, i);
    if (table) {
      add({ kind: "table", table: table.seg }, leftFor(indentOf(line)));
      i = table.end - 1;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      add({ kind: "heading", level: heading[1]!.length, text: heading[2]! }, leftFor(0));
      continue;
    }

    const title = NEXT_RE.test(line) ? null : TITLE_RE.exec(line);
    if (title) {
      add({ kind: "heading", level: 4, text: title[1]! }, leftFor(0));
      continue;
    }

    if (RULE_RE.test(line)) {
      add({ kind: "rule" }, leftFor(0));
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body = [line.replace(QUOTE_RE, "")];
      while (i + 1 < lines.length && QUOTE_RE.test(lines[i + 1]!)) body.push(lines[++i]!.replace(QUOTE_RE, ""));
      add({ kind: "quote", text: body.join("\n") }, leftFor(indentOf(line)));
      continue;
    }

    const item = ITEM_RE.exec(line);
    if (item) {
      const indent = item[1]!.length;
      const marker = /\d/.test(item[2]!) ? item[2]! : "-";
      const left = leftFor(indent);
      const width = marker.length + 1;
      add({ kind: "item", marker, width, text: item[3]!, next: NEXT_RE.test(item[3]!) }, left);
      open.push({ indent, text: left + width });
      continue;
    }

    const next = NEXT_RE.test(line);
    const indent = indentOf(line);
    const inList = open.some((o) => o.indent < indent);
    if (running && !next && (inList || open.length === 0)) {
      running.text += `\n${inList ? line.trimStart() : line}`;
      continue;
    }
    // Outside a list, leading spaces are kept: they may be lining something up.
    const left = leftFor(indent);
    add({ kind: "text", text: inList ? line.trimStart() : line, next }, left);
  }
  return out;
}

// A code span (any number of backticks), or bold with code spans kept whole inside it. Bold has
// to hug its words and stand clear of paths, so globs like src/**/*.ts stay as typed.
const INLINE_RE =
  /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)|(?<![\w/*])\*\*(?=[^\s*])((?:`[^`]+`|(?!`[^`]+`)(?!\*\*)[\s\S])+)(?<=\S)\*\*(?![\w/*])/g;

/** `code` and **bold** in a piece of text. All of it, code included, goes through `render` for links. */
export function Inline({ text, render }: { text: string; render: Render }) {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > at) out.push(<span key={at}>{render(text.slice(at, m.index))}</span>);
    out.push(
      m[3] !== undefined ? (
        <b key={m.index} className="md-bold">
          <Inline text={m[3]} render={render} />
        </b>
      ) : (
        <code key={m.index} className="md-code">
          {render(m[1]!.length > 1 ? m[2]!.replace(/^ (.+) $/s, "$1") : m[2]!)}
        </code>
      ),
    );
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(<span key={at}>{render(text.slice(at))}</span>);
  return <>{out}</>;
}

function BlockView({ block: b, render }: { block: Placed; render: Render }) {
  switch (b.kind) {
    case "code":
      return <pre className="md-pre">{b.text}</pre>;
    case "table":
      return <MdTable seg={b.table} renderCell={(t) => <Inline text={t} render={render} />} />;
    case "rule":
      return <hr className="md-rule" />;
    case "quote":
      return (
        <blockquote className="md-quote">
          <Blocks text={b.text} render={render} />
        </blockquote>
      );
    case "heading":
      return (
        <div role="heading" aria-level={Math.min(6, b.level + 2)} className={`md-heading ${b.level < 3 ? "md-heading-big" : ""}`}>
          <Inline text={b.text} render={render} />
        </div>
      );
    case "item":
      // The marker is real text, so a copied list is still a list.
      return (
        <div className={`md-item ${b.next ? "md-next" : ""}`} style={{ paddingLeft: `${b.width}ch`, textIndent: `-${b.width}ch` }}>
          <span className={b.marker === "-" ? "md-bullet" : "md-step"}>{b.marker} </span>
          <Inline text={b.text} render={render} />
        </div>
      );
    case "text":
      return (
        <div className={b.next ? "md-next" : ""}>
          <Inline text={b.text} render={render} />
        </div>
      );
  }
}

function Blocks({ text, render }: { text: string; render: Render }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <>
      {blocks.map((b, i) => (
        <div key={i} className={b.gap ? "md-gap" : undefined} style={b.left ? { marginLeft: `${b.left}ch` } : undefined}>
          <BlockView block={b} render={render} />
        </div>
      ))}
    </>
  );
}

/** Claude's text with its markdown drawn. `render` draws plain runs of text: links, paths, refs. */
export function Markdown({ text, render }: { text: string; render: Render }) {
  return (
    <div className="md">
      <Blocks text={text} render={render} />
    </div>
  );
}
