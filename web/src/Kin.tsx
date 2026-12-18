import { createContext, useContext } from "react";
import type { Related, Session } from "../../server/types.ts";
import type { Ref } from "../../server/types.ts";
import { focusRefs, RefLink, refLabel, RowRefs, sessionName } from "./Refs.tsx";

/**
 * Sessions tied to each other: one started another (it made the other's branch), or they share
 * a card. Each still sits in its own section by what it needs; the ties show as "from X" on a
 * row, a list in the panel, and an outline on every linked row while you're on one of them.
 */
export interface KinApi {
  byId: Map<string, Session>;
  open: (id: string) => void;
  /** The row the pointer is on, so its kin light up. Null when it leaves. */
  hover: (id: string | null) => void;
}

export const KinContext = createContext<KinApi>({ byId: new Map(), open: () => {}, hover: () => {} });

const KIN_LABEL: Record<Related["kind"], string> = {
  "started-by": "started by",
  started: "started",
  "same-card": "same card",
};

const STATUS_WORD: Record<Session["status"], { text: string; cls: string }> = {
  waiting: { text: "needs you", cls: "text-needs" },
  done: { text: "your move", cls: "text-needs" },
  failing: { text: "failing", cls: "text-fail" },
  working: { text: "working", cls: "text-working" },
  blocked: { text: "waiting on", cls: "text-blocked" },
  idle: { text: "idle", cls: "text-code-dim" },
  closed: { text: "closed", cls: "text-code-dim" },
};

const label = (s: Session) => sessionName(s) ?? s.branch ?? s.project;

/** The session that started this one, if it's on the deck. */
export function useStartedBy(s: Session): Session | undefined {
  const { byId } = useContext(KinContext);
  const r = s.related.find((x) => x.kind === "started-by");
  return r ? byId.get(r.id) : undefined;
}

/** The card a session is about: the one it's on now, else its first. */
export function leadCard(s: Session): Ref | undefined {
  const cards = focusRefs(s).own.filter((r) => r.kind === "card");
  return cards.find((r) => r.current) ?? cards[0];
}

// What to call a linked session in a note: its card if it has one, else its name.
const short = (s: Session) => {
  const card = leadCard(s);
  return card ? refLabel(card) : label(s);
};

/**
 * The cards of the sessions that started this one, oldest first, as "sc-123 › " before its
 * own refs, so a row for spun-off work still says what it came out of.
 */
export function Lineage({ s }: { s: Session }) {
  const { byId } = useContext(KinContext);
  const chain: { from: Session; card: Ref }[] = [];
  const seen = new Set([s.id]);
  let at: Session | undefined = s;
  for (let i = 0; i < 3 && at; i++) {
    const up: Related | undefined = at.related.find((x) => x.kind === "started-by");
    const parent: Session | undefined = up ? byId.get(up.id) : undefined;
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    const card = leadCard(parent);
    if (card) chain.unshift({ from: parent, card });
    at = parent;
  }
  if (chain.length === 0) return null;
  return (
    <span className="text-[#b48cff]" title={chain.map((c) => `started by ${label(c.from)}`).join("\n")}>
      {chain.map((c) => (
        <span key={c.from.id}>
          {" "}
          <RefLink r={c.card} /> ›
        </span>
      ))}
    </span>
  );
}

/** "↳ from X" for a row's name cell; the full name and the rest of its kin on hover. */
export function KinNote({ s, long = false, only }: { s: Session; long?: boolean; only?: "others" }) {
  const { byId } = useContext(KinContext);
  // "others": everything but where it came from, when FromLine already says that.
  const startedBy = useStartedBy(s);
  const parent = only === "others" ? undefined : startedBy;
  const kids = s.related.filter((r) => r.kind === "started").flatMap((r) => byId.get(r.id) ?? []);
  const started = kids.length;
  const siblings = s.related.filter((r) => r.kind === "same-card").length;
  if (!parent && !started && !siblings) return null;
  const parentCard = parent && leadCard(parent);
  const bits = [
    parent && (long ? `from ${parentCard ? `${refLabel(parentCard)} · ` : ""}${label(parent)}` : "↳"),
    long && started > 0 && `started ${started > 3 ? started : kids.map(short).join(", ")}`,
    long && siblings > 0 && `${siblings} on the same card`,
  ].filter(Boolean);
  if (bits.length === 0) return null;
  const title = [parent && `started by ${label(parent)}`, started && `started ${started} other sessions`, siblings && `${siblings} other sessions on the same card`]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="text-[#b48cff]" title={title}>
      {bits.join(" · ")}
      {long ? "" : " "}
    </span>
  );
}

/** The panel's list of linked sessions, each one click away. */
export function LinkedSessions({ s }: { s: Session }) {
  const { byId, open } = useContext(KinContext);
  const kin = s.related.flatMap((r) => {
    const other = byId.get(r.id);
    return other ? [{ r, other }] : [];
  });
  if (kin.length === 0) return null;
  return (
    <ul className="my-1 space-y-0.5 text-xs">
      {kin.map(({ r, other }) => (
        <li key={r.id} className="flex min-w-0 items-baseline gap-2">
          <span className="w-20 shrink-0 text-[#b48cff]">{KIN_LABEL[r.kind]}</span>
          <span className={`w-20 shrink-0 uppercase ${STATUS_WORD[other.status].cls}`}>{STATUS_WORD[other.status].text}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              open(other.id);
            }}
            className="min-w-0 truncate text-left text-white underline decoration-code-dim decoration-dotted underline-offset-4 hover:decoration-code"
            title={`open ${label(other)}`}
          >
            {label(other)}
          </button>
          <span className="shrink-0 text-code-dim">
            <RowRefs refs={focusRefs(other).own} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Outlines the rows linked to `id`, wherever they're listed. */
export function KinStyle({ id }: { id: string | null }) {
  const { byId } = useContext(KinContext);
  const s = id ? byId.get(id) : undefined;
  if (!s || s.related.length === 0) return null;
  const rows = s.related.map((r) => `[data-row="${CSS.escape(r.id)}"]`).join(", ");
  return <style>{`${rows} { outline: 1px dashed #b48cff; outline-offset: -1px; }`}</style>;
}

/**
 * Where spun-off work came from, as its own line: the parent's card with its state, and the
 * parent session one click away. Sits above the session's own cards.
 */
export function FromLine({ s }: { s: Session }) {
  const { open } = useContext(KinContext);
  const parent = useStartedBy(s);
  if (!parent) return null;
  const card = leadCard(parent);
  return (
    <div className="mt-0.5 flex min-w-0 items-baseline gap-2 text-xs">
      <span className="shrink-0 text-[#b48cff]">↳ from</span>
      {card && (
        <>
          <RefLink r={card} />
          <span className="shrink-0 uppercase text-code-dim">{card.state}</span>
        </>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          open(parent.id);
        }}
        className="min-w-0 truncate text-left text-white underline decoration-code-dim decoration-dotted underline-offset-4 hover:decoration-code"
        title={`open the session that started this one (${STATUS_WORD[parent.status].text})`}
      >
        {card?.title ?? label(parent)}
      </button>
      <span className={`shrink-0 uppercase ${STATUS_WORD[parent.status].cls}`}>{STATUS_WORD[parent.status].text}</span>
    </div>
  );
}
