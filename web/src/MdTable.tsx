import { type ReactNode, useState } from "react";
import { Inline } from "./Markdown.tsx";

type Align = "left" | "center" | "right";
export type TableSegment = { kind: "table"; head: string[]; align: Align[]; rows: string[][]; raw: string };
type Segment = { kind: "text"; text: string } | TableSegment;

const ROW_RE = /^\s*\|.*\|\s*$/;
const SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

// A row's cells: split on pipes that aren't escaped or inside `code`.
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let code = false;
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\" && body[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "`") {
      code = !code;
      cur += ch;
    } else if (ch === "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function alignOf(sep: string): Align {
  const s = sep.trim();
  if (s.startsWith(":") && s.endsWith(":")) return "center";
  if (s.endsWith(":")) return "right";
  return "left";
}

/** The table starting at line `i`, if one does, and the line after it: a pipe row, a |---| row, then pipe rows. */
export function tableAt(lines: string[], i: number): { seg: TableSegment; end: number } | null {
  const line = lines[i]!;
  const sep = lines[i + 1];
  if (!ROW_RE.test(line) || sep === undefined || !SEP_RE.test(sep)) return null;
  const rows: string[][] = [];
  let end = i + 2;
  while (end < lines.length && ROW_RE.test(lines[end]!)) rows.push(cells(lines[end++]!));
  return { seg: { kind: "table", head: cells(line), align: cells(sep).map(alignOf), rows, raw: lines.slice(i, end).join("\n") }, end };
}

/** Text split into prose and the markdown tables in it. */
export function splitTables(text: string): Segment[] {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let prose: string[] = [];
  const flush = () => {
    if (prose.length) out.push({ kind: "text", text: prose.join("\n") });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const table = tableAt(lines, i);
    if (table) {
      // The blank lines around a table become its margin, not extra gaps.
      if (prose.at(-1)?.trim() === "") prose.pop();
      flush();
      out.push(table.seg);
      i = lines[table.end]?.trim() === "" ? table.end : table.end - 1;
    } else prose.push(lines[i]!);
  }
  flush();
  return out;
}

export function MdTable({ seg, renderCell }: { seg: TableSegment; renderCell: (t: string) => ReactNode }) {
  const [raw, setRaw] = useState(false);
  const width = Math.max(seg.head.length, ...seg.rows.map((r) => r.length));
  const cols = Array.from({ length: width }, (_, i) => i);
  return (
    <div className="md-table-wrap group/table relative my-1.5">
      <button
        type="button"
        onClick={() => setRaw(!raw)}
        className="md-table-toggle absolute -top-0.5 right-0 z-10 hidden px-1 text-[10px] uppercase tracking-wider group-hover/table:block"
        title={raw ? "show it as a table" : "show the markdown, to copy it"}
      >
        {raw ? "table" : "raw"}
      </button>
      {raw ? (
        <pre className="overflow-x-auto whitespace-pre">{seg.raw}</pre>
      ) : (
        <div className="overflow-x-auto">
          <table className="md-table">
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c} style={{ textAlign: seg.align[c] ?? "left" }}>
                    {renderCell(seg.head[c] ?? "")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {seg.rows.map((row, r) => (
                <tr key={r}>
                  {cols.map((c) => (
                    <td key={c} style={{ textAlign: seg.align[c] ?? "left" }}>
                      {renderCell(row[c] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Text left as typed, except its markdown tables, drawn as tables. `render` draws everything else. */
export function WithTables({ text, render }: { text: string; render: (t: string) => ReactNode }) {
  const segs = splitTables(text);
  if (segs.length === 1 && segs[0]!.kind === "text") return <>{render(text)}</>;
  return (
    <>
      {segs.map((s, i) => (s.kind === "text" ? <span key={i}>{render(s.text)}</span> : <MdTable key={i} seg={s} renderCell={(t) => <Inline text={t} render={render} />} />))}
    </>
  );
}
