import type { Ci, Ref, Session, Worktree } from "../../server/types.ts";

const STATE_STYLE: Record<string, string> = {
  open: "text-code",
  draft: "text-code-dim",
  merged: "text-[#b48cff] [text-shadow:0_0_4px_rgb(180_140_255/0.6)]",
  closed: "text-fail",
  build: "text-code",
  test: "text-needs [text-shadow:0_0_4px_rgb(255_176_0/0.6)]",
  paused: "text-code-dim",
  released: "text-[#b48cff] [text-shadow:0_0_4px_rgb(180_140_255/0.6)]",
  done: "text-[#b48cff] [text-shadow:0_0_4px_rgb(180_140_255/0.6)]",
};

/**
 * What a session is about vs. what it only talked about. Only the branches it worked on and the
 * PRs it opened decide what it's about; guessing from mentions kept labeling planning sessions
 * with whatever card came up.
 */
// Cards lead, then PRs, then issues, everywhere a session's refs are listed.
const KIND_ORDER: Record<Ref["kind"], number> = { card: 0, pr: 1, issue: 2 };

export function focusRefs(s: Session): { own: Ref[]; mentioned: Ref[] } {
  const own = s.refs.filter((r) => r.source === "own").sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  return { own, mentioned: s.refs.filter((r) => r.source === "mention") };
}

const SHIPPED = "text-[#b48cff] [text-shadow:0_0_4px_rgb(180_140_255/0.6)]";

/**
 * Where a closed session left its work: the PR decides if there is one, then a local merge
 * of its branch, then the card, then how its last turn ended.
 */
export function closedOutcome(s: Session): { text: string; cls: string } {
  const { own } = focusRefs(s);
  const prs = own.filter((r) => r.kind === "pr");
  const pr = prs[0];
  const card = own.find((r) => r.kind === "card");
  // A stack: say how much of it landed.
  if (prs.length > 1) {
    const merged = prs.filter((r) => r.state === "merged").length;
    const open = prs.filter((r) => r.state === "open" || r.state === "draft");
    if (merged === prs.length) return { text: `shipped · ${merged} PRs merged`, cls: SHIPPED };
    if (open.length > 0) {
      const which = open.length === 1 ? `${refLabel(open[0]!)} ${open[0]!.state}` : `${open.length} open`;
      return { text: `left in review · ${merged} of ${prs.length} merged, ${which}`, cls: "text-blocked" };
    }
    if (merged > 0) return { text: `shipped · ${merged} of ${prs.length} PRs merged`, cls: SHIPPED };
    return { text: `abandoned · ${prs.length} PRs closed`, cls: "text-fail" };
  }
  if (pr?.state === "merged") return { text: `shipped · ${refLabel(pr)} merged`, cls: SHIPPED };
  if (pr?.state === "open" || pr?.state === "draft") {
    return { text: `left in review · ${refLabel(pr)} ${pr.state}`, cls: "text-blocked" };
  }
  if (pr?.state === "closed") return { text: `abandoned · ${refLabel(pr)} closed`, cls: "text-fail" };
  if (!pr && s.mergedInto) return { text: `shipped · ${s.branch} merged into ${s.mergedInto}`, cls: SHIPPED };
  if (card && (card.state === "released" || card.state === "done")) {
    return { text: `shipped · ${refLabel(card)} ${card.state}`, cls: SHIPPED };
  }
  const where = card ? ` · ${refLabel(card)} ${card.state}` : "";
  if (s.turnEnd === "failing") return { text: `closed while failing${where}`, cls: "text-fail" };
  if (s.turnEnd === "mid-turn") return { text: `abandoned mid-turn${where}`, cls: "text-needs" };
  return { text: `${card ? "no PR" : "finished"}${where}`, cls: "text-code-dim" };
}


/**
 * What to call a session: your /rename if you gave it one (only you change that), else its
 * card or issue title, else Claude Code's AI title. Fixed, so it's findable later; `topic`
 * is the part that moves.
 */
export function sessionName(s: Session): string | null {
  return s.customTitle ?? focusRefs(s).own.find((r) => r.kind !== "pr")?.title ?? focusRefs(s).own[0]?.title ?? s.title;
}

/** True if every word of the filter shows up somewhere in what the session is or was about. */
export function sessionMatches(s: Session, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [
    s.id, s.project, s.cwd, s.branch, s.customTitle, s.title, s.topic, s.lastPrompt,
    ...s.recentPrompts,
    ...s.refs.flatMap((r) => [r.label, r.title]),
    ...s.worktrees.flatMap((w) => [w.path, w.branch]),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

export function refLabel(r: Ref) {
  // A PR in another repo says which: widgets PR #806.
  return r.repo ? `${r.repo.split("/").pop()} ${r.label}` : r.label;
}

const CI_MARK: Record<Ci, { text: string; cls: string; title: string }> = {
  failing: { text: "✕ CI", cls: "text-fail", title: "checks failing" },
  pending: { text: "… CI", cls: "text-needs", title: "checks running" },
  passing: { text: "✓ CI", cls: "text-code-dim", title: "checks passing" },
};

/** How an open PR's checks are doing. Nothing for a PR that's done or has no checks. */
export function CiMark({ ci }: { ci?: Ci }) {
  if (!ci) return null;
  const m = CI_MARK[ci];
  return (
    <span className={`shrink-0 whitespace-nowrap ${m.cls}`} title={m.title}>
      {m.text}
    </span>
  );
}

const MAINLINE = new Set(["main", "master", "develop", "trunk"]);

/** PRs in stack order: each one after the PR whose branch it builds on. */
export function stackOrder(prs: Ref[]): Ref[] {
  const byHead = new Map(prs.filter((p) => p.head).map((p) => [p.head!, p]));
  const onTop = new Map<string, Ref[]>();
  const roots: Ref[] = [];
  for (const p of [...prs].sort((a, b) => a.id - b.id)) {
    if (p.base && byHead.has(p.base) && byHead.get(p.base) !== p) onTop.set(p.base, [...(onTop.get(p.base) ?? []), p]);
    else roots.push(p);
  }
  const out: Ref[] = [];
  const walk = (p: Ref) => {
    if (out.includes(p)) return;
    out.push(p);
    for (const next of onTop.get(p.head ?? "") ?? []) walk(next);
  };
  roots.forEach(walk);
  // A cycle has no root; keep whatever the walk missed.
  return [...out, ...prs.filter((p) => !out.includes(p))];
}

/** Its work grouped by card: each card with the PRs whose branch names it, then the rest. */
export function workGroups(own: Ref[]): { card: Ref | null; items: Ref[] }[] {
  const cards = own.filter((r) => r.kind === "card");
  const rest = own.filter((r) => r.kind !== "card");
  const claimed = new Set<Ref>();
  const groups: { card: Ref | null; items: Ref[] }[] = cards.map((card) => {
    const re = new RegExp(`\\bsc-${card.id}\\b`, "i");
    const items = stackOrder(rest.filter((r) => r.kind === "pr" && !claimed.has(r) && re.test(r.head ?? "")));
    items.forEach((r) => claimed.add(r));
    return { card, items };
  });
  const loose = rest.filter((r) => !claimed.has(r));
  const prs = stackOrder(loose.filter((r) => r.kind === "pr"));
  const other = loose.filter((r) => r.kind !== "pr");
  if (prs.length + other.length > 0) groups.push({ card: null, items: [...prs, ...other] });
  return groups;
}

/** One card or PR of each, at most: what most sessions are, and what RefList shows as is. */
function isSimple(own: Ref[]): boolean {
  const n = (k: Ref["kind"]) => own.filter((r) => r.kind === k).length;
  return n("card") <= 1 && n("pr") <= 1 && n("issue") <= 1;
}

const PIP: Record<string, string> = {
  merged: "bg-[#b48cff] shadow-[0_0_4px_rgb(180_140_255/0.7)]",
  open: "bg-code",
  draft: "border border-code-dim",
  closed: "bg-fail/60",
};

/** A PR as one small square: its state's color, red when its checks fail, amber while they run. */
function Pip({ r }: { r: Ref }) {
  const cls = r.ci === "failing" ? "bg-fail" : r.ci === "pending" ? "bg-needs" : (PIP[r.state] ?? "bg-code-dim");
  return (
    <a
      href={r.url}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => e.stopPropagation()}
      title={`${refLabel(r)} ${r.state}${r.ci ? `, CI ${r.ci}` : ""}: ${r.title}`}
      className={`pip inline-block h-2 w-2 shrink-0 hover:outline hover:outline-1 hover:outline-white ${cls}`}
    />
  );
}

/**
 * A session's cards and PRs in a list row, always in one order: its card (and a count of any
 * others), its PR with a square per PR, then issues.
 */
export function RowRefs({ refs }: { refs: Ref[] }) {
  const cards = refs.filter((r) => r.kind === "card");
  const prs = refs.filter((r) => r.kind === "pr");
  const issues = refs.filter((r) => r.kind === "issue");
  const card = cards.find((r) => r.current) ?? cards[0];
  const pr = prs.find((r) => r.current) ?? prs[0];
  const more = cards.filter((r) => r !== card);
  const lead = [card, pr, ...issues].filter((r): r is Ref => !!r);
  return (
    <>
      {lead.map((r, i) => (
        <span key={`${r.tracker}:${r.repo ?? ""}:${r.id}`}>
          {i === 0 ? " " : " · "}
          <RefLink r={r} />
          {r === card && more.length > 0 && (
            <span className="text-code-dim" title={more.map((m) => `${refLabel(m)} ${m.state}: ${m.title}`).join("\n")}>
              {" "}+{more.length} {more.length === 1 ? "card" : "cards"}
            </span>
          )}
          {/* A square per PR, even a lone one: its state and CI at a glance. */}
          {r === pr && (
            <span className="ml-1.5 inline-flex items-center gap-0.5 align-middle">
              {stackOrder(prs).map((p) => (
                <Pip key={`${p.repo ?? ""}:${p.id}`} r={p} />
              ))}
            </span>
          )}
        </span>
      ))}
    </>
  );
}

function RefRow({ r, prefix, pick = false }: { r: Ref; prefix?: string; pick?: boolean }) {
  const stacked = r.kind === "pr" && r.base && !MAINLINE.has(r.base);
  return (
    <li className="flex min-w-0 items-baseline gap-2">
      {prefix && <span className="shrink-0 text-code-dark">{prefix}</span>}
      <a
        href={r.url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        className="shrink-0 border border-code-dim px-1 font-bold text-white hover:border-code hover:bg-code hover:text-black hover:[text-shadow:none]"
      >
        {refLabel(r)} ↗
      </a>
      <span className={`shrink-0 uppercase ${STATE_STYLE[r.state] ?? "text-code-dim"}`}>{r.state}</span>
      <CiMark ci={r.ci} />
      <span className="min-w-0 flex-1 truncate" title={r.title}>
        {r.title}
      </span>
      {stacked && (
        <span className="shrink-0 text-code-dim" title={`builds on ${r.base}`}>
          on {r.base!.split("/").pop()}
        </span>
      )}
      {pick && r.current && <span className="shrink-0 font-bold text-white">◂ now</span>}
    </li>
  );
}

/**
 * Everything a session worked on: each card with its PRs in stack order, other PRs and issues,
 * and the worktrees, when there was more than one. One of each stays the plain list.
 */
export function WorkList({ refs, worktrees = [], className = "" }: { refs: Ref[]; worktrees?: Worktree[]; className?: string }) {
  const many = worktrees.length > 1;
  if (isSimple(refs) && !many) return <RefList refs={refs} className={className} />;
  // "now" only says something when there's more than one of its kind to pick from.
  const pick = (r: Ref) => refs.filter((x) => x.kind === r.kind).length > 1;
  return (
    <div className={`space-y-1 text-xs ${className}`}>
      {workGroups(refs).map((g) => (
        <ul key={g.card ? `card:${g.card.id}` : "loose"} className="space-y-0.5">
          {g.card && <RefRow r={g.card} pick={pick(g.card)} />}
          {g.items.map((r, i) => (
            <RefRow key={`${r.tracker}:${r.repo ?? ""}:${r.id}`} r={r} pick={pick(r)} prefix={g.card ? (i === g.items.length - 1 ? "└" : "├") : undefined} />
          ))}
        </ul>
      ))}
      {many && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-code-dim">
          <span className="uppercase">worktrees</span>
          {worktrees.map((w, i) => (
            <span key={w.path} className={`min-w-0 truncate ${w.current ? "text-white" : ""} ${w.gone ? "line-through opacity-70" : ""}`} title={`${w.path}${w.branch ? ` (${w.branch})` : ""}${w.gone ? ", removed" : ""}`}>
              {i > 0 && <span className="text-code-dark">· </span>}
              {w.path.split("/").pop()}
              {w.current && " ◂ now"}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** One line per card/PR: number, state, title. Links out without opening the session. */
export function RefList({ refs, className = "" }: { refs: Ref[]; className?: string }) {
  if (refs.length === 0) return null;
  return (
    <ul className={`space-y-0.5 text-xs ${className}`}>
      {refs.map((r) => (
        <li key={`${r.tracker}:${r.repo ?? ""}:${r.id}`} className="flex min-w-0 items-baseline gap-2">
          <a
            href={r.url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="shrink-0 border border-code-dim px-1 font-bold text-white hover:border-code hover:bg-code hover:text-black hover:[text-shadow:none]"
          >
            {refLabel(r)} ↗
          </a>
          <span className={`shrink-0 uppercase ${STATE_STYLE[r.state] ?? "text-code-dim"}`}>{r.state}</span>
          <CiMark ci={r.ci} />
          <span className="min-w-0 truncate" title={r.title}>
            {r.title}
          </span>
        </li>
      ))}
    </ul>
  );
}

// Card/issue/PR mentions inside Claude's text. A known ref links to its own URL with its
// title on hover; an unlooked-up sc-123 or PR #123 links to the session's tracker prefix.
const MENTION_RE = /(\bsc-\d{2,6}\b|\bPR\s*#?\d{3,6}\b|(?<![\w/])#\d{3,6}\b)/gi;

export function WithMentions({ text, s }: { text: string; s: Pick<Session, "refs" | "refLinks"> }) {
  return (
    <>
      {text.split(MENTION_RE).map((part, i) => {
        if (i % 2 === 0) return part;
        const n = Number(part.match(/\d+$/)?.[0]);
        const tracker = /^sc-/i.test(part) ? "shortcut" : "github";
        const ref = s.refs.find((r) => r.tracker === tracker && r.id === n);
        // A bare #123 could be anything (a list item, a color, another repo), so it only
        // links once it resolved to a real issue or PR. sc-123 and PR #123 say what they are.
        const guess = !part.startsWith("#") && s.refLinks[tracker];
        const href = ref?.url ?? (guess ? `${guess}${n}` : null);
        return href ? (
          <a
            key={i}
            href={href}
            target="_blank"
            rel="noreferrer"
            title={ref?.title}
            onClick={(e) => e.stopPropagation()}
            className="underline decoration-code-dim decoration-dotted underline-offset-4 hover:decoration-code"
          >
            {part}
          </a>
        ) : (
          part
        );
      })}
    </>
  );
}

/** A ref's label as a link, for places that list refs inline. */
export function RefLink({ r }: { r: Ref }) {
  return (
    <a
      href={r.url}
      target="_blank"
      rel="noreferrer"
      title={r.title}
      onClick={(e) => e.stopPropagation()}
      className="underline decoration-code-dim decoration-dotted underline-offset-4 hover:decoration-code"
    >
      {refLabel(r)}
    </a>
  );
}
