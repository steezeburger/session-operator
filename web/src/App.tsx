import { type CSSProperties, Fragment, type ReactNode, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Behavior, Effort, OperatorState, PendingDecision, PermissionUpdate, Session, SessionStatus } from "../../server/types.ts";
import { setFavicon } from "./favicon.ts";
import { dissolve, Score, SettingsPanel, useFun, useSettings } from "./Fun.tsx";
import { HudBottom, HudLeftRail, HudMeters, HudScore } from "./Hud.tsx";
import { Radar } from "./Radar.tsx";
import { MatrixRain } from "./MatrixRain.tsx";
import { FromLine, KinContext, type KinApi, KinNote, KinStyle, Lineage } from "./Kin.tsx";
import { closedOutcome, focusRefs, RowRefs, sessionMatches, sessionName, WorkList } from "./Refs.tsx";
import { PauseMenu, untilLabel } from "./Pause.tsx";
import { TermButton } from "./TermButton.tsx";
import { KeyHint, OPERATOR_INPUT, useKeys } from "./keys.tsx";
import { FoldMark, foldProps, useFolds } from "./Fold.tsx";
import { WithPaths } from "./Paths.tsx";
import { ReplyBox } from "./ReplyBox.tsx";
import { SessionDetail } from "./SessionDetail.tsx";
import { ago, effortOf, type Sort, SortControl, type SortCtx, sortRows, useSort } from "./Sort.tsx";

// Six meanings only: amber = needs the user, red = failing, cyan = waiting on the world (CI, deploy),
// bright green = running, dark green = idle, outline = closed.
const NEEDS_YOU = "bg-needs text-black [text-shadow:none] pulse";
// `bar` is the status in rich rows: a stripe down the row's edge and the word in its color.
const STATUS_STYLE: Record<SessionStatus, { label: string; block: string; bar: string; next: string }> = {
  waiting: { label: "NEEDS YOU", block: NEEDS_YOU, bar: "border-needs bg-needs/10 text-needs", next: "Answer it" },
  done: { label: "YOUR MOVE", block: NEEDS_YOU, bar: "border-needs bg-needs/10 text-needs", next: "Read + reply" },
  failing: { label: "FAILING", block: "bg-fail text-black [text-shadow:none]", bar: "border-fail bg-fail/10 text-fail", next: "Check on it" },
  working: { label: "WORKING", block: "bg-working text-black [text-shadow:none]", bar: "border-working bg-working/10 text-working", next: "Let it run" },
  blocked: { label: "WAITING ON", block: "bg-blocked text-black [text-shadow:none]", bar: "border-blocked bg-blocked/10 text-blocked", next: "-" },
  idle: { label: "IDLE", block: "bg-code-dark text-code-dim", bar: "border-code-dark text-code-dim", next: "-" },
  closed: { label: "CLOSED", block: "border border-code-dim text-code-dim", bar: "border-code-dim text-code-dim", next: "-" },
};

const GROUPS: { key: string; title: string; statuses: SessionStatus[]; color: string }[] = [
  { key: "needs", title: "Needs you", statuses: ["waiting", "done"], color: "bg-needs" },
  { key: "failing", title: "Failing", statuses: ["failing"], color: "bg-fail" },
  { key: "blocked", title: "Waiting on something", statuses: ["blocked"], color: "bg-blocked" },
  { key: "working", title: "Working", statuses: ["working"], color: "bg-working" },
];

const BORDER = "border border-code-dim";

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function useOperatorState() {
  const [state, setState] = useState<OperatorState | null>(null);
  const [offline, setOffline] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/state");
      setState(await res.json());
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    const events = new EventSource("/api/events");
    events.addEventListener("change", () => void refresh());
    events.onerror = () => setOffline(true);
    // The server pushes a change for every hook event and transcript write. This only catches what
    // a dropped connection or a missed file event let slip.
    const poll = setInterval(() => void refresh(), 30_000);
    return () => {
      events.close();
      clearInterval(poll);
    };
  }, [refresh]);

  return { state, offline, refresh };
}

// How long a row that's about to move shades in for, and how long the pointer has to rest before
// the list may change under it.
const COUNT_MS = 700;
const QUIET_MS = 500;
// The longest the list waits on you, so a missed pointerup or a forgotten draft can't freeze it.
const MAX_HOLD_MS = 4000;

/** Names a list element so it slides, fades or morphs between snapshots instead of jumping. */
function vt(name: string): CSSProperties {
  return { viewTransitionName: name.replace(/[^\w-]/g, "_") };
}

// Where each row lives in the list: the group (or section) it's drawn in, by id.
function placements(st: OperatorState): Map<string, string> {
  const v = sortState(st);
  const at = new Map<string, string>();
  for (const p of v.approvals) at.set(p.id, "approve");
  for (const g of v.groups) for (const s of g.rows) at.set(s.id, g.key);
  for (const s of v.paused) at.set(s.id, "paused");
  for (const s of v.idle) at.set(s.id, "idle");
  for (const s of v.closed) at.set(s.id, "closed");
  return at;
}

const PLACE_NAMES: Record<string, string> = {
  approve: "approve",
  ...Object.fromEntries(GROUPS.map((g) => [g.key, g.title.toLowerCase()])),
  paused: "paused",
  idle: "idle",
  closed: "closed",
};

// Over a row a held update will move to another group, or drop, so you don't aim at it. The
// shade sweeps in from the left over COUNT_MS (`useCalmState`), then stays until the row moves. An overlay, not opacity: the pulsing "needs you" stripe drowns out a plain dim.
function Leaving({ to }: { to: string | undefined }) {
  if (to === undefined) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-end px-2 outline-1 outline-offset-1 outline-dashed outline-code-dim">
      <div data-countdown className="absolute inset-0 origin-left scale-x-0 bg-black/60 motion-reduce:scale-x-100" />
      <span className="relative border border-code-dim bg-black px-1.5 text-xs font-bold uppercase text-code-dim [text-shadow:none]">→ {to}</span>
    </div>
  );
}

// Where each thing sits in the list. Other changes (text, times, a status within its group) land
// without a transition.
function layoutKey(st: OperatorState) {
  const v = sortState(st);
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  return JSON.stringify([ids(v.approvals), v.groups.map((g) => ids(g.rows)), ids(v.idle), ids(v.closed), ids(v.pending)]);
}

/**
 * The state the session list draws from. An update that moves rows first shades those rows in
 * over COUNT_MS (`leaving` names them, and where to), then lands animated once you've stopped
 * aiming at the list: pointer still and no scroll for QUIET_MS, no button held, nothing typed in
 * it. Text-only updates just wait for that.
 */
function useCalmState(live: OperatorState | null, list: RefObject<HTMLElement | null>, animate: boolean) {
  const [shown, setShown] = useState(live);
  const [settled, setSettled] = useState(true);
  // Starts the shade for rows not shaded yet.
  const countRef = useRef<() => void>(() => {});
  // The rows shaded now, and the ones shaded when the count last started: a move lands only once
  // every row it moves has been shaded.
  const shading = useRef(new Set<string>());
  const counted = useRef(new Set<string>());
  // Moving a row takes it off the page for a moment, which drops focus from a box in it. The box
  // you're in, and its caret, from just before the list changes.
  const focused = useRef<{ el: Element; caret: [number | null, number | null] } | null>(null);
  const show = (next: OperatorState) => {
    const el = document.activeElement;
    focused.current = el && list.current?.contains(el)
      ? { el, caret: el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? [el.selectionStart, el.selectionEnd] : [null, null] }
      : null;
    setShown(next);
  };
  useLayoutEffect(() => {
    const f = focused.current;
    focused.current = null;
    if (!f || !f.el.isConnected || document.activeElement === f.el || !(f.el instanceof HTMLElement)) return;
    f.el.focus({ preventScroll: true });
    if (f.el instanceof HTMLTextAreaElement || f.el instanceof HTMLInputElement) f.el.setSelectionRange(f.caret[0], f.caret[1]);
  }, [shown]);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let down = false;
    let aimedAt = -Infinity;
    let countEnds = 0;
    let heldSince = 0;
    const typing = () => {
      const a = document.activeElement;
      return (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) && el.contains(a) && a.value !== "";
    };
    const check = () => {
      clearTimeout(timer);
      const now = performance.now();
      const wait = Math.max(countEnds - now, aimedAt + QUIET_MS - now, down || typing() ? QUIET_MS : 0);
      const left = heldSince + MAX_HOLD_MS - now;
      if (wait > 0 && left > 0) timer = setTimeout(check, Math.min(wait, left));
      else {
        heldSince = 0;
        down = false;
        setSettled(true);
      }
    };
    const hold = () => {
      if (!heldSince) heldSince = performance.now();
      setSettled(false);
    };
    const aim = () => {
      aimedAt = performance.now();
      hold();
      check();
    };
    // Runs once per shade; one already full stays full, so moving the pointer never replays it.
    const count = () => {
      counted.current = new Set(shading.current);
      countEnds = performance.now() + COUNT_MS;
      hold();
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        for (const shade of el.querySelectorAll("[data-countdown]")) {
          if (shade.getAnimations().length === 0) {
            shade.animate([{ scale: "0 1" }, { scale: "1 1" }], { duration: COUNT_MS, fill: "forwards" });
          }
        }
      }
      check();
    };
    const press = () => {
      down = true;
      aim();
    };
    const release = () => {
      down = false;
    };
    countRef.current = count;
    el.addEventListener("pointermove", aim);
    el.addEventListener("pointerdown", press);
    el.addEventListener("input", aim);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("scroll", aim, { passive: true });
    // The cockpit scrolls the list itself, not the page.
    el.addEventListener("scroll", aim, { passive: true });
    window.addEventListener("blur", release);
    return () => {
      clearTimeout(timer);
      el.removeEventListener("pointermove", aim);
      el.removeEventListener("pointerdown", press);
      el.removeEventListener("input", aim);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("scroll", aim);
      el.removeEventListener("scroll", aim);
      window.removeEventListener("blur", release);
    };
  }, [list]);

  useEffect(() => {
    if (!live || live === shown) return;
    const moves = shown && layoutKey(live) !== layoutKey(shown);
    // Shade a move's rows the moment it arrives, aiming or not.
    if (moves && ![...movedRows(shown, live).keys()].every((id) => counted.current.has(id))) {
      countRef.current();
      return;
    }
    if (shown && !settled) return;
    if (shown && JSON.stringify(live) === JSON.stringify(shown)) return;
    if (moves) counted.current = new Set();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (moves && animate && !still && document.startViewTransition) document.startViewTransition(() => flushSync(() => show(live)));
    else show(live);
  }, [live, shown, settled, animate]);

  // Row id -> where it's going.
  const leaving = live && shown ? movedRows(shown, live) : new Map<string, string>();
  shading.current = new Set(leaving.keys());
  return { shown, leaving };
}

// The state as it will be once the server catches up on what you just answered: those sessions
// back at work, those approvals gone. So your own answer moves its row without waiting on a poll.
function withSent(st: OperatorState | null, sent: Set<string>): OperatorState | null {
  if (!st || sent.size === 0) return st;
  return {
    ...st,
    pending: st.pending.filter((p) => !sent.has(p.id) && !sent.has(p.sessionId)),
    sessions: st.sessions.map((s) =>
      sent.has(s.id) && (s.status === "waiting" || s.status === "done") ? { ...s, status: "working" as const } : s,
    ),
  };
}

// Rows that sit somewhere else in `next`, or not at all: id -> where they go.
function movedRows(cur: OperatorState, next: OperatorState) {
  const to = placements(next);
  const moved = new Map<string, string>();
  for (const [id, at] of placements(cur)) {
    const dest = to.get(id);
    if (dest !== at) moved.set(id, dest ? (PLACE_NAMES[dest] ?? dest) : "gone");
  }
  return moved;
}

// Everything the page shows, sorted into where it goes.
function sortState(state: OperatorState | null, query = "") {
  const all = state?.sessions ?? [];
  // The running operator gets its own strip; the rest are the sessions it runs.
  const operators = all.filter((s) => s.role === "operator" && s.live);
  const everyone = all.filter((s) => !operators.includes(s));
  // What the filter lets through. Groups list those; `allGroups` counts everyone.
  const sessions = everyone.filter((s) => sessionMatches(s, query));
  // Paused ones sit in their own group, whatever their status, and count for nothing up top.
  const active = sessions.filter((s) => !s.paused);
  const pending = state?.pending ?? [];
  const operatorIds = new Set(operators.map((s) => s.id));
  const grouped = (from: Session[]) => GROUPS.map((g) => ({ ...g, rows: from.filter((s) => g.statuses.includes(s.status)) }));
  return {
    all,
    operators,
    everyone,
    sessions,
    pending,
    paused: sessions.filter((s) => s.paused),
    pausedCount: everyone.filter((s) => s.paused).length,
    idle: active.filter((s) => s.status === "idle"),
    closed: active.filter((s) => s.status === "closed"),
    // Approvals show inside their session's card. Only one whose session isn't listed gets its own.
    approvals: pending.filter((p) => !operatorIds.has(p.sessionId) && !everyone.some((s) => s.id === p.sessionId)),
    groups: grouped(active),
    allGroups: grouped(everyone.filter((s) => !s.paused)),
  };
}

function GroupHeader({
  name,
  title,
  count,
  color,
  lead,
  open,
  onToggle,
  children,
}: {
  name: string;
  title: string;
  count: number;
  color: string;
  open: boolean;
  onToggle: (key: string) => void;
  /** Goes in the left column's slot on this line: the sort control, on the first header. */
  lead?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="mb-1 flex items-center gap-2">
      <div className={GUTTER}>{lead}</div>
      <h2
        style={vt(`g-${name}`)}
        {...foldProps(name, open, onToggle)}
        className="flex min-w-0 flex-1 items-center gap-2 text-xs font-bold uppercase tracking-widest"
      >
        <FoldMark open={open} />
        <span className={`inline-block h-2.5 w-2.5 ${color}`} />
        {">"} {title} <span className="hud-hide">[{count}]</span>
        {children && (
          // Its controls don't fold the section.
          <span className="ml-auto font-normal normal-case tracking-normal" onClick={(e) => e.stopPropagation()}>
            {children}
          </span>
        )}
      </h2>
    </div>
  );
}

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
}

const OPTION = "border px-2 py-1 text-left text-sm [text-shadow:none]";

/** AskUserQuestion as clickable options. A lone single-choice question sends on click. */
function QuestionForm({ questions, onAnswer }: { questions: Question[]; onAnswer: (answers: Record<string, string>) => void }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const typed = (q: Question | undefined) => (q ? (other[q.question]?.trim() ?? "") : "");
  const answerFor = (q: Question) => [...(picked[q.question] ?? []), ...(typed(q) ? [typed(q)] : [])];
  const ready = questions.every((q) => answerFor(q).length > 0);
  const instant = questions.length === 1 && !questions[0]?.multiSelect;
  const send = () => onAnswer(Object.fromEntries(questions.map((q) => [q.question, answerFor(q).join(", ")])));

  const pick = (q: Question, label: string) => {
    if (instant) return onAnswer({ [q.question]: label });
    setPicked((cur) => {
      const now = cur[q.question] ?? [];
      const next = q.multiSelect ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label];
      return { ...cur, [q.question]: next };
    });
  };

  return (
    <div className="mt-1 space-y-3">
      {questions.map((q) => (
        <fieldset key={q.question} className="min-w-0">
          <legend className="text-sm text-white">
            {q.header && <span className="mr-2 border border-code-dim px-1 text-xs uppercase text-code-dim">{q.header}</span>}
            {q.question}
            {q.multiSelect && <span className="ml-2 text-xs text-code-dim">(pick any)</span>}
          </legend>
          <div className="mt-1 grid gap-1">
            {(q.options ?? []).map((o) => {
              const on = (picked[q.question] ?? []).includes(o.label);
              return (
                <button
                  key={o.label}
                  type="button"
                  data-pick
                  onClick={() => pick(q, o.label)}
                  className={`${OPTION} ${on ? "border-code bg-code text-black" : "border-code-dim bg-black hover:border-code"}`}
                >
                  <KeyHint />
                  <span className="font-bold">{o.label}</span>
                  {o.description && <span className={`ml-2 text-xs ${on ? "text-black" : "text-code-dim"}`}>{o.description}</span>}
                </button>
              );
            })}
            <input
              value={other[q.question] ?? ""}
              onChange={(e) => setOther((cur) => ({ ...cur, [q.question]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && ready) send();
              }}
              placeholder="other..."
              className="border border-code-dark bg-black px-2 py-1 text-sm text-code placeholder:text-code-dim focus:border-code focus:outline-none"
            />
          </div>
        </fieldset>
      ))}
      {(!instant || typed(questions[0])) && (
        <button
          type="button"
          disabled={!ready}
          data-key="y"
          onClick={send}
          className="border border-code bg-code px-5 py-1 text-sm font-bold uppercase text-black [text-shadow:none] enabled:hover:bg-black enabled:hover:text-code disabled:opacity-40"
        >
          <KeyHint k="y" />
          Send answers
        </button>
      )}
    </div>
  );
}

/** What the terminal's "Yes, and don't ask again ..." option says for one suggested rule. */
function suggestionLabel(u: PermissionUpdate): string {
  const where =
    u.destination === "session"
      ? " this session"
      : u.destination === "localSettings" || u.destination === "projectSettings"
        ? " in this project"
        : u.destination === "userSettings"
          ? " anywhere"
          : "";
  if (u.type === "addRules" && u.rules?.length) {
    const rules = u.rules.map((x) => (x.ruleContent ? `${x.toolName}(${x.ruleContent})` : x.toolName)).join(", ");
    return `don't ask again for ${rules}${where}`;
  }
  if (u.type === "setMode" && u.mode) return `switch to ${u.mode} mode${where}`;
  if (u.type === "addDirectories" && u.directories?.length) return `allow ${u.directories.join(", ")}${where}`;
  return u.type;
}

export type DecideExtra = { answers?: Record<string, string>; suggestion?: number };

// `inline`: drawn inside its session's card, which already says which session it is.
function PendingCard({
  p,
  now,
  inline = false,
  onDecide,
}: {
  p: PendingDecision;
  now: number;
  inline?: boolean;
  onDecide: (b: Behavior, extra?: DecideExtra) => void;
}) {
  const waited = Math.max(0, Math.round((now - new Date(p.createdAt).getTime()) / 1000));
  const questions = p.toolName === "AskUserQuestion" ? ((p.toolInput as { questions?: Question[] } | null)?.questions ?? null) : null;
  const input = JSON.stringify(p.toolInput, null, 2);
  const project = p.cwd.split("/").filter(Boolean).pop() ?? p.cwd;
  return (
    <article className={`flex border border-needs bg-black/85 ${inline ? "mt-2" : "glow-needs"}`}>
      {!inline && <div className="w-2 shrink-0 bg-needs pulse" />}
      <div className="min-w-0 flex-1 p-2">
        <div className="flex items-baseline justify-between gap-4 text-xs uppercase text-needs [text-shadow:0_0_4px_rgb(255_176_0/0.6)]">
          <span className="font-bold">
            {inline ? p.toolName : `${project} → ${p.toolName}`}
          </span>
          <span>also in its terminal · {waited < 60 ? `${waited}s` : `${Math.round(waited / 60)}m`}</span>
        </div>
        {p.detail && <p className="mt-1 text-sm text-white">{p.detail}</p>}
        {questions ? (
          <QuestionForm questions={questions} onAnswer={(answers) => onDecide("allow", { answers })} />
        ) : (
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all border border-code-dark bg-code-dark/40 px-2 py-1 text-xs">
            {p.summary}
          </pre>
        )}
        {!questions && input && input !== JSON.stringify(p.summary) && (
          <details className="mt-1 text-xs">
            <summary className="cursor-pointer uppercase text-code-dim">Full tool input</summary>
            <pre className={`${BORDER} mt-1 max-h-64 overflow-auto p-2`}>{input}</pre>
          </details>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!questions && <button
            type="button"
            data-key="y"
            onClick={() => onDecide("allow")}
            className="border border-code bg-code px-5 py-1 text-sm font-bold uppercase text-black [text-shadow:none] hover:bg-black hover:text-code hover:[text-shadow:0_0_4px_rgb(0_255_65/0.6)]"
          >
            <KeyHint k="y" />
            Approve
          </button>}
          {!questions &&
            p.suggestions.map((u, i) => (
              <button
                key={i}
                type="button"
                data-pick
                onClick={() => onDecide("allow", { suggestion: i })}
                title={JSON.stringify(u)}
                className="max-w-full truncate border border-code px-3 py-1 text-left text-sm font-bold text-code hover:bg-code hover:text-black hover:[text-shadow:none]"
              >
                <KeyHint />
                Yes, {suggestionLabel(u)}
              </button>
            ))}
          <button
            type="button"
            data-key="n"
            onClick={() => onDecide("deny")}
            className="border border-fail bg-fail px-5 py-1 text-sm font-bold uppercase text-black [text-shadow:none] hover:bg-black hover:text-fail"
          >
            <KeyHint k="n" />
            {questions ? "Skip" : "Deny"}
          </button>
          {!inline && <span className="ml-2 truncate text-xs text-code-dim">{p.cwd}</span>}
        </div>
      </div>
    </article>
  );
}

// Name the repo, not the worktree folder; the branch or card says which worktree.
function repoName(s: Session) {
  return s.repo ?? s.project;
}

function SessionRow({ s, now, rich, leaving, onOpen }: { s: Session; now: number; rich: boolean; leaving: string | undefined; onOpen: () => void }) {
  const style = STATUS_STYLE[s.status];
  const kin = useContext(KinContext);
  const { own: refs } = focusRefs(s);
  const worktrees = s.worktrees.length;
  const outcome = s.status === "closed" ? closedOutcome(s) : null;
  const next =
    outcome?.text ??
    (s.paused ? `paused ${untilLabel(s, now)}` : null) ??
    (s.status === "blocked" ? (s.blockedOn ?? "-") : s.status === "waiting" || s.status === "failing" ? s.statusDetail : style.next);
  return (
    // A div, not a button: it holds ref links, and links can't nest in a button.
    <div
      role="button"
      tabIndex={0}
      data-row={s.id}
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      onPointerEnter={() => kin.hover(s.id)}
      onPointerLeave={() => kin.hover(null)}
      style={vt(`s-${s.id}`)}
      className={`hud-line group relative grid w-full cursor-pointer grid-cols-[5.5rem_1fr_2.5rem] items-stretch text-left text-xs leading-tight hover:bg-code-dark/50 md:grid-cols-[5.5rem_15rem_1fr_14rem_2.5rem] ${rich ? "py-0.5" : ""}`}
    >
      {/* Paused: its real status, minus the pulse, since you've put it off. */}
      <div
        data-st={s.status}
        className={`px-1.5 py-0.5 font-bold ${rich ? `border-l-[3px] ${style.bar} ${s.paused ? "opacity-60" : ""}` : s.paused ? style.block.replace("pulse", "opacity-60") : style.block}`}
      >
        {style.label}
      </div>
      <div className="min-w-0 px-1.5 py-0.5" title={`${s.cwd}${s.branch ? ` (${s.branch})` : ""}`}>
        <div className="truncate">
          <span className="hud-name font-bold">{repoName(s)}</span>
          <Lineage s={s} />
          {refs.length > 0 ? (
            <span className="text-white">
              <RowRefs refs={refs} />
            </span>
          ) : (
            s.branch && <span className="text-code-dim"> {s.branch}</span>
          )}
        </div>
        {rich && refs.length > 0 && (s.branch || worktrees > 1) && (
          <div className="truncate text-code-dim">
            {s.branch}
            {worktrees > 1 && <span> · {worktrees} worktrees</span>}
          </div>
        )}
      </div>
      <div className="hidden min-w-0 px-1.5 py-0.5 md:block" title={[sessionName(s), s.topic && `now: ${s.topic}`].filter(Boolean).join("\n") || undefined}>
        <div className="truncate">
          {!rich && <KinNote s={s} />}
          {sessionName(s) ?? "-"}
          {!rich && s.topic && <span className="text-code-dim"> · now: {s.topic}</span>}
        </div>
        {rich && (s.topic || s.related.length > 0) && (
          <div className="truncate text-code-dim">
            <KinNote s={s} long />
            {s.related.length > 0 && s.topic && " · "}
            {s.topic && `now: ${s.topic}`}
          </div>
        )}
      </div>
      <div
        className={`hidden truncate px-1.5 py-0.5 font-bold uppercase md:block ${s.status === "blocked" ? "text-blocked [text-shadow:0_0_4px_rgb(0_229_255/0.6)]" : (outcome?.cls ?? "")}`}
        title={next}
      >
        {next}
      </div>
      <div className="px-1.5 py-0.5 text-right tabular-nums text-code-dim">{ago(s.lastActivity, now)}</div>
      {/* Over the row's right end on hover, so the grid keeps its columns. */}
      <div className="absolute right-12 top-0 hidden group-hover:block">
        <TermButton s={s} />
      </div>
      <Leaving to={leaving} />
    </div>
  );
}

// The operator is always just the operator: no card, title or next step borrowed from the
// sessions it talks about. White is its color and nobody else's. Pinned, so it's one glance
// and one keystroke away however far down the list you are.
function OperatorConsole({
  s,
  now,
  pending,
  tally,
  onOpen,
  onDecide,
}: {
  s: Session;
  now: number;
  pending: PendingDecision[];
  tally: { title: string; count: number; color: string }[];
  onOpen: () => void;
  onDecide: (id: string, b: Behavior, extra?: DecideExtra) => void;
}) {
  const waiting = s.status === "waiting" || pending.length > 0;
  const busy = s.status === "working";
  const style = waiting ? STATUS_STYLE.waiting : busy ? STATUS_STYLE.working : null;
  // What it's doing now, or what it last said to you.
  const line = pending.length > 0
    ? null
    : waiting
      ? s.statusDetail
      : busy
        ? s.lastPrompt && `on: ${s.lastPrompt}`
        : s.lastReply;
  return (
    <article data-row={s.id} className={`${waiting ? "glow-needs border-needs" : "glow-op border-white"} mt-2 flex border bg-black`}>
      <div className={`w-2 shrink-0 ${waiting ? "pulse bg-needs" : busy ? "bg-working" : "bg-white"}`} />
      <div className="min-w-0 flex-1 p-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpen}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-xs hover:bg-code-dark/50"
            title={s.cwd}
          >
            <span className={`px-1.5 py-0.5 font-bold ${style?.block ?? "bg-white text-black [text-shadow:none]"}`}>
              {style?.label ?? "READY"}
            </span>
            <span className="font-bold uppercase tracking-widest text-white [text-shadow:0_0_6px_rgb(255_255_255/0.6)]">
              Operator
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-3 text-code-dim">
              {tally.map((t) => (
                <span key={t.title} className="hud-hide hidden items-center gap-1 sm:flex" title={t.title}>
                  <span className={`inline-block h-2 w-2 ${t.color}`} />
                  {t.count} {t.title.toLowerCase()}
                </span>
              ))}
              <span>{ago(s.lastActivity, now)}</span>
            </span>
          </button>
          <TermButton s={s} />
        </div>
        {line && (
          <button
            type="button"
            onClick={onOpen}
            title={line}
            className={`hud-subtitle mt-1 line-clamp-3 w-full cursor-pointer text-left text-sm ${waiting ? "font-bold text-needs" : busy ? "text-code-dim" : "text-white"}`}
          >
            {"› "}
            <WithCode text={line} s={s} />
          </button>
        )}
        {pending.length > 0 && (
          <div className="mt-2 max-h-[45vh] space-y-2 overflow-y-auto">
            {pending.map((p) => (
              <PendingCard key={p.id} p={p} now={now} onDecide={(b, a) => onDecide(p.id, b, a)} />
            ))}
          </div>
        )}
        {pending.length === 0 && (
          <ReplyBox
            sessionId={s.id}
            says={s.nextSays}
            inputId={OPERATOR_INPUT}
            placeholder="tell the operator (o to jump here, shift+enter for a new line, ? for keys)"
          />
        )}
      </div>
    </article>
  );
}

// One imperative line per "needs you" session: what the user does next, not what Claude did.
function nextStep(s: Session): string {
  if (s.status === "waiting") return `In its terminal: ${s.statusDetail}`;
  if (s.nextAction) return s.nextAction;
  return s.nextLoading ? "" : "No clear ask - open it to see the last message";
}

// Four bars, like phone signal, but more bars is more of your time: <1m, under 5m, under 15m, 15m+.
// Quick ones are green, slow ones amber (red stays for failing), and the heaviest glows.
// Unlit while it's still being estimated. Hover for the why.
const EFFORT_STEPS = [1, 5, 15];

function effortTime(minutes: number) {
  return minutes < 1 ? "<1m" : minutes < 60 ? `~${minutes}m` : `~${Math.round(minutes / 30) / 2}h`;
}

function EffortBars({ effort }: { effort: Effort | null }) {
  const level = effort ? 1 + EFFORT_STEPS.filter((m) => effort.minutes >= m).length : 0;
  const lit = level <= 2 ? "bg-code" : level === 3 ? "bg-needs" : "bg-needs shadow-[0_0_6px_rgb(255_176_0/0.9)]";
  return (
    <span className="group relative flex items-center gap-1.5 text-xs [text-shadow:none]">
      <span className="flex h-4 shrink-0 items-end gap-0.5">
        {[1, 2, 3, 4].map((bar) => (
          <span key={bar} className={`w-1.5 ${bar <= level ? lit : "bg-code-dark"}`} style={{ height: `${bar * 25}%` }} />
        ))}
      </span>
      {effort && <span className={level >= 3 ? "font-bold text-needs" : "text-code-dim"}>{effortTime(effort.minutes)}</span>}
      <span className="pointer-events-none absolute left-0 top-full z-20 mt-1 hidden whitespace-nowrap border border-code-dim bg-black px-2 py-1 font-normal text-code-dim group-hover:block">
        {effort ? (
          <>
            <span className={`font-bold ${level >= 3 ? "text-needs" : "text-code"}`}>{effortTime(effort.minutes)}</span>
            {effort.why && <span className="text-white"> · {effort.why}</span>}
            <span className="block">rough time to understand and decide, not to click</span>
          </>
        ) : (
          "no estimate yet"
        )}
      </span>
    </span>
  );
}

// The left column: one fixed-width cell per row, so whatever it shows lines up down the list.
const GUTTER = "w-24 shrink-0 sm:w-28";
// Lines a collapsed group's title up with the rows: the column plus the gap after it.
const PAST_GUTTER = "ml-[6.5rem] sm:ml-[7.5rem]";

// Needs-you rows always show their effort; any other sort adds its value underneath.
function NeedsCell({ s, sort, ctx }: { s: Session; sort: Sort; ctx: SortCtx }) {
  const value = sort.def.key === "effort" ? null : sort.def.cell(s, ctx);
  return (
    <div className={`${GUTTER} pt-2 text-xs`}>
      <EffortBars effort={effortOf(s, ctx.pendingFor(s.id))} />
      {value && (
        <div className="mt-1 truncate text-code-dim" title={`${sort.def.label}: ${value}`}>
          {value}
        </div>
      )}
    </div>
  );
}

// Table rows are one line: just the sort's value.
function rowCell(s: Session, sort: Sort, ctx: SortCtx): string {
  if (sort.def.key === "effort") {
    const e = effortOf(s, ctx.pendingFor(s.id));
    return e ? effortTime(e.minutes) : "-";
  }
  return sort.def.cell(s, ctx) ?? "-";
}

// `code` spans from Claude's text, shown as bright chips so commands stand out.
function WithCode({ text, s }: { text: string; s: Session }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
          <code key={i} className="bg-code-dark px-1 normal-case text-white [text-shadow:0_0_4px_rgb(214_255_223/0.6)]">
            <WithPaths text={part.slice(1, -1)} s={s} />
          </code>
        ) : (
          <WithPaths key={i} text={part} s={s} />
        ),
      )}
    </>
  );
}

function NeedsYouCard({
  s,
  now,
  pending,
  leaving,
  onOpen,
  onDecide,
  onSent,
  cell,
}: {
  s: Session;
  now: number;
  pending: PendingDecision[];
  leaving: string | undefined;
  cell: ReactNode;
  onOpen: () => void;
  onDecide: (id: string, b: Behavior, extra?: DecideExtra) => void;
  onSent: () => void;
}) {
  const action = nextStep(s);
  const focus = focusRefs(s);
  const kin = useContext(KinContext);
  return (
    <div style={vt(`s-${s.id}`)} className="flex gap-2">
      {cell}
      <article
        tabIndex={0}
        data-row={s.id}
        onClick={onOpen}
        onKeyDown={(e) => e.key === "Enter" && onOpen()}
        onPointerEnter={() => kin.hover(s.id)}
        onPointerLeave={() => kin.hover(null)}
        className="glow-needs relative flex min-w-0 flex-1 cursor-pointer border border-needs bg-black/85 hover:bg-code-dark/30"
      >
        <div className="pulse w-2 shrink-0 bg-needs" />
        <div className="min-w-0 flex-1 p-2">
          <div className="flex items-baseline justify-between gap-4 text-xs">
            <span className="min-w-0 truncate" title={s.cwd}>
              <span className="hud-name font-bold">{repoName(s)}</span>
              {s.branch && <span className="text-code-dim"> {s.branch}</span>}
              {sessionName(s) && <span className="text-code-dim"> · {sessionName(s)}</span>}
              {s.topic && <span className="text-code-dim"> · now: {s.topic}</span>}
            </span>
            <span className="flex shrink-0 items-baseline gap-2 text-code-dim">
              {ago(s.lastActivity, now)} ago
              <PauseMenu ids={[s.id]} />
              <TermButton s={s} />
            </span>
          </div>
          <FromLine s={s} />
          {s.related.some((r) => r.kind !== "started-by") && (
            <div className="mt-0.5 truncate text-xs">
              <KinNote s={s} long only="others" />
            </div>
          )}
          <WorkList refs={focus.own} worktrees={s.worktrees} className="mt-1" />
          {pending.length > 0 ? (
            // Its approvals and questions are the next step, answerable right here.
            <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
              {pending.map((p) => (
                <PendingCard key={p.id} p={p} now={now} inline onDecide={(b, x) => onDecide(p.id, b, x)} />
              ))}
            </div>
          ) : (
            <p className="mt-1 text-lg font-bold text-needs [text-shadow:0_0_6px_rgb(255_176_0/0.7)]">
              {"→ "}
              {action ? <WithCode text={action} s={s} /> : <span className="cursor text-code-dim">decoding next step</span>}
            </p>
          )}
          {s.nextUrl && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              {s.nextUrl && (
                <a
                  href={s.nextUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="border border-needs px-2 font-bold text-needs hover:bg-needs hover:text-black hover:[text-shadow:none]"
                >
                  open {s.nextUrl.replace(/^https?:\/\//, "")} ↗
                </a>
              )}
            </div>
          )}
          {s.lastReply && (
            <p className="mt-1 truncate text-xs text-code-dim" title={s.lastReply}>
              claude: {s.lastReply}
            </p>
          )}
          {s.live && pending.length === 0 && <ReplyBox sessionId={s.id} says={s.nextSays} onSent={onSent} />}
        </div>
        <Leaving to={leaving} />
      </article>
    </div>
  );
}

function SessionTable({
  name,
  sessions,
  now,
  leaving,
  onOpen,
  sort,
  ctx,
  rich,
}: {
  name: string;
  sessions: Session[];
  now: number;
  rich: boolean;
  leaving: Map<string, string>;
  onOpen: (id: string) => void;
  sort: Sort;
  ctx: SortCtx;
}) {
  // One grid row per session, so each cell shares its row's height. The table's border and glow
  // are a box behind the rows' column.
  const n = sessions.length;
  return (
    <div className="grid grid-cols-[6rem_1fr] gap-x-2 sm:grid-cols-[7rem_1fr]">
      <div style={{ ...vt(`t-${name}`), gridColumn: 2, gridRow: `1 / span ${n + 1}` }} className={`hud-table-box ${BORDER} glow bg-black/85`} />
      {/* Column headers: the cockpit's inventory labels, small and dim in Matrix. */}
      <div style={{ gridColumn: 2, gridRow: 1 }} className="hud-only deck-head mx-px grid-cols-[5.5rem_1fr_2.5rem] md:grid-cols-[5.5rem_15rem_1fr_14rem_2.5rem]">
        <span className="px-1.5">Status</span>
        <span className="px-1.5">Repo</span>
        <span className="hidden px-1.5 md:block">Task</span>
        <span className="hidden px-1.5 md:block">Next</span>
        <span className="px-1.5 text-right">Age</span>
      </div>
      {sessions.map((s, i) => {
        const value = rowCell(s, sort, ctx);
        return (
          <Fragment key={s.id}>
            <div
              style={{ ...vt(`c-${name}-${s.id}`), gridColumn: 1, gridRow: i + 2 }}
              className="self-center truncate text-xs leading-tight text-code-dim"
              title={`${sort.def.label}: ${value}`}
            >
              {value}
            </div>
            <div
              style={{ gridColumn: 2, gridRow: i + 2 }}
              className={`deck-cell mx-px min-w-0 ${i % 2 ? "deck-zebra" : ""} ${i === 0 ? "" : "border-t border-code-dark"} ${i === n - 1 ? "mb-px" : ""}`}
            >
              <SessionRow s={s} now={now} rich={rich} leaving={leaving.get(s.id)} onOpen={() => onOpen(s.id)} />
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}

export function App() {
  const { state, offline, refresh } = useOperatorState();
  const now = useNow();
  const [openId, setOpenId] = useState<string | null>(null);
  // Opened by key, the panel keeps the cursor out of its reply box, so j/k still move.
  const [byKey, setByKey] = useState(false);
  const openRow = useCallback((id: string) => {
    setByKey(false);
    setOpenId(id);
  }, []);
  const close = useCallback(() => setOpenId(null), []);
  const [query, setQuery] = useState("");
  const { settings, change: changeSetting, error: settingsError } = useSettings();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const filterBox = useRef<HTMLInputElement>(null);
  const deckHeader = useRef<HTMLDivElement>(null);

  const decide = async (id: string, behavior: Behavior, extra?: DecideExtra) => {
    const res = await fetch(`/api/decisions/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ behavior, ...extra }),
    }).catch(() => null);
    void refresh();
    return res?.ok ?? false;
  };

  // Sessions and approvals you just answered. Dropped once the server agrees they've moved, or
  // after a while if it never does (then the row moves back).
  const [sent, setSent] = useState(new Set<string>());
  const markSent = useCallback((id: string) => {
    if (settings.dissolve) dissolve(id);
    setSent((cur) => new Set(cur).add(id));
    setTimeout(() => setSent((cur) => {
      const next = new Set(cur);
      next.delete(id);
      return next;
    }), 10_000);
  }, [settings.dissolve]);

  // The header, operator strip and panel are pinned, so they stay live. The list below holds
  // still while you're aiming at it.
  const listRef = useRef<HTMLDivElement>(null);
  // The filter narrows what's listed; the tab icon, counts and lone approvals still see everyone.
  const { all, operators, everyone, sessions, pending, approvals, allGroups, pausedCount } = sortState(state, query);
  const openSession = all.find((s) => s.id === openId);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const kinApi = useMemo<KinApi>(() => ({ byId: new Map(all.map((s) => [s.id, s])), open: openRow, hover: setHoverId }), [all, openRow]);
  // No animation behind the panel: the snapshots would draw over it.
  const answered = useMemo(() => withSent(state, sent), [state, sent]);
  const { shown, leaving } = useCalmState(answered, listRef, !openId);
  const list = sortState(shown, query);
  useEffect(() => {
    const at = state ? placements(state) : new Map<string, string>();
    setSent((cur) => {
      const next = new Set([...cur].filter((id) => at.get(id) === "needs" || at.get(id) === "approve"));
      return next.size === cur.size ? cur : next;
    });
  }, [state]);
  const pendingFor = (id: string) => list.pending.filter((p) => p.sessionId === id);
  const [sort, pickSort, flipSort] = useSort();
  const folds = useFolds();
  const ctx: SortCtx = { now, pendingFor };
  const sorted = (rows: Session[]) => sortRows(rows, sort, ctx);
  // The sort control sits on the first open group's header line, right above the column.
  const sortControl = <SortControl sort={sort} onPick={pickSort} onFlip={flipSort} />;
  const firstHeader = list.approvals.length > 0 ? "approve" : list.groups.find((g) => g.rows.length > 0)?.key;
  const nothingActive =
    shown && list.approvals.length === 0 && list.paused.length === 0 && list.groups.every((g) => g.rows.length === 0);
  // The tab icon goes amber, and the title counts, while anything waits on you.
  const needsCount =
    (allGroups.find((g) => g.key === "needs")?.rows.length ?? 0) +
    approvals.length +
    operators.filter((s) => s.status === "waiting" || pending.some((p) => p.sessionId === s.id)).length;
  useEffect(() => setFavicon(needsCount), [needsCount]);
  const fun = useFun(state, settings, needsCount, pausedCount);
  const hud = settings.theme === "hud";
  const keys = useKeys({
    openId,
    open: (id) => {
      setByKey(true);
      setOpenId(id);
    },
    isSession: (id) => all.some((s) => s.id === id),
    filterBox,
    header: deckHeader,
    modalOpen: settingsOpen,
    onSettings: () => setSettingsOpen(true),
    onDensity: () => void changeSetting("richRows", !settings.richRows),
  });

  const operatorStrip = (
    <>
      {operators.map((s) => (
        <OperatorConsole
          key={s.id}
          s={s}
          now={now}
          pending={pending.filter((p) => p.sessionId === s.id)}
          tally={[
            ...allGroups.filter((g) => g.rows.length > 0).map((g) => ({ title: g.title, count: g.rows.length, color: g.color })),
            ...(pausedCount > 0 ? [{ title: "Paused", count: pausedCount, color: "border border-code-dim" }] : []),
          ]}
          onOpen={() => openRow(s.id)}
          onDecide={(id, b, a) => void decide(id, b, a)}
        />
      ))}
      {state && operators.length === 0 && (
        <p className="mt-2 border border-dashed border-code-dim px-2 py-1 text-xs text-code-dim">
          no operator running - start one with <code className="bg-code-dark px-1 text-white">sop operator</code>
        </p>
      )}
    </>
  );

  return (
    <KinContext.Provider value={kinApi}>
    <main className={hud ? "hud-deck" : "mx-auto max-w-6xl px-4 pb-4"}>
      {settings.rain && !hud && <MatrixRain calm={fun.calm} burst={fun.burst} />}
      {hud && fun.burst > 0 && settings.shipped && <div key={fun.burst} className="hud-burst" aria-hidden="true" />}
      {fun.banner}
      {settingsOpen && (
        <SettingsPanel
          settings={settings}
          error={settingsError}
          points={state?.points}
          onChange={changeSetting}
          onClose={closeSettings}
        />
      )}
      {/* Named so rows mid-transition stay under it, not drawn on top. */}
      <div ref={deckHeader} style={vt("deck-header")} className={hud ? "hud-top" : "sticky top-0 z-20 bg-black pb-2 pt-4"}>
        {hud && settings.points && state && <HudScore points={state.points} floaters={fun.floaters} />}
        <header className={`${BORDER} glow flex items-baseline justify-between bg-black/85 px-2 py-1`}>
          <h1 className="cursor shrink-0 text-sm font-bold uppercase tracking-widest">Session operator</h1>
          <input
            ref={filterBox}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.stopPropagation();
              setQuery("");
              e.currentTarget.blur();
            }}
            placeholder="/ filter: name, topic, branch, card, what you said"
            className="mx-4 min-w-0 flex-1 border-b border-code-dark bg-transparent px-1 text-xs text-white caret-code outline-none placeholder:text-code-dark focus:border-code"
          />
          {offline ? (
            <span className="pulse shrink-0 bg-fail px-2 text-xs font-bold uppercase text-black [text-shadow:none]">connection lost</span>
          ) : (
            <span className="shrink-0 text-xs text-code-dim">
              {settings.points && !hud && state && <Score points={state.points} floaters={fun.floaters} />}
              <button type="button" onClick={() => setSettingsOpen(true)} className="hud-hide mr-3 hover:text-code" title="Settings">
                settings
              </button>
              <button type="button" onClick={keys.showHelp} className="hud-hide mr-3 hover:text-code" title="Keyboard shortcuts">
                ? keys
              </button>
              {query ? `${sessions.length} of ${everyone.length} match` : hud ? `${everyone.length} sessions online` : `${everyone.length} signals in the matrix`}
            </span>
          )}
        </header>
        {hud ? (
          <HudMeters groups={allGroups} />
        ) : settings.radar ? (
          <div className="deck-instruments">
            <div className="min-w-0">{operatorStrip}</div>
            <Radar className={`${BORDER} glow bg-black/85`} sessions={everyone} now={now} onOpen={openRow} />
          </div>
        ) : (
          operatorStrip
        )}
      </div>

      <div ref={listRef} data-hud-view={hud || undefined} className={hud ? "hud-view" : undefined}>
        {!firstHeader && (
          <div className="mt-6 flex">
            <div className={GUTTER}>{sortControl}</div>
          </div>
        )}
        {list.approvals.length > 0 && (
          <section data-section="approve" className="mt-6">
            <GroupHeader
              name="approve"
              title="Approve?"
              count={list.approvals.length}
              color="bg-needs"
              lead={sortControl}
              open={folds.isOpen("approve")}
              onToggle={folds.toggle}
            />
            {folds.isOpen("approve") && <div className="space-y-2">
              {list.approvals.map((p) => (
                <div key={p.id} data-row={p.id} style={vt(`p-${p.id}`)} className="relative flex gap-2">
                  <div className={`${GUTTER} pt-2`}>
                    <EffortBars effort={p.effort} />
                  </div>
                  <PendingCard
                    p={p}
                    now={now}
                    onDecide={(b, a) => void decide(p.id, b, a).then((ok) => ok && markSent(p.id))}
                  />
                  <Leaving to={leaving.get(p.id)} />
                </div>
              ))}
            </div>}
          </section>
        )}

        {list.groups
          .filter((g) => g.rows.length > 0)
          .map((g) => (
            <section key={g.key} data-section={g.key} className="mt-6">
              <GroupHeader
                name={g.key}
                title={g.title}
                count={g.rows.length}
                color={g.color}
                lead={firstHeader === g.key && sortControl}
                open={folds.isOpen(g.key)}
                onToggle={folds.toggle}
              >
                {g.key === "needs" && g.rows.length > 1 && (
                  <PauseMenu ids={g.rows.map((s) => s.id)} label={query ? `pause these ${g.rows.length}` : "pause all"} />
                )}
              </GroupHeader>
              {!folds.isOpen(g.key) ? null : g.key === "needs" ? (
                <div className="space-y-2">
                  {sorted(g.rows).map((s) => (
                    <NeedsYouCard
                      key={s.id}
                      cell={<NeedsCell s={s} sort={sort} ctx={ctx} />}
                      s={s}
                      now={now}
                      pending={pendingFor(s.id)}
                      leaving={leaving.get(s.id)}
                      onOpen={() => openRow(s.id)}
                      // Its last approval answered, it goes back to work.
                      onDecide={(id, b, x) =>
                        void decide(id, b, x).then((ok) => ok && pendingFor(s.id).length === 1 && markSent(s.id))
                      }
                      onSent={() => markSent(s.id)}
                    />
                  ))}
                </div>
              ) : (
                <SessionTable name={g.key} sessions={sorted(g.rows)} now={now} leaving={leaving} onOpen={openRow} sort={sort} ctx={ctx} rich={settings.richRows} />
              )}
            </section>
          ))}

        {query && list.sessions.length === 0 ? (
          <p style={vt("empty")} className={`${BORDER} mt-6 border-dashed bg-black/85 p-3 text-center text-sm`}>no session matches "{query}"</p>
        ) : (
          nothingActive && (
            <p style={vt("empty")} className={`${BORDER} mt-6 border-dashed bg-black/85 p-3 text-center text-sm`}>wake up... nothing is running</p>
          )
        )}

        {list.paused.length > 0 && (
          <section data-section="paused" className="mt-6">
            <h2
              style={vt("g-paused")}
              {...foldProps("paused", folds.isOpen("paused"), folds.toggle)}
              className={`${PAST_GUTTER} mb-1 text-xs font-bold uppercase tracking-widest text-code-dim`}
            >
              <FoldMark open={folds.isOpen("paused")} />
              <span className="mr-2 inline-block h-2.5 w-2.5 border border-code-dim align-middle" />
              Paused [{list.paused.length}]
            </h2>
            {folds.isOpen("paused") && <SessionTable name="paused" sessions={sorted(list.paused)} now={now} leaving={leaving} onOpen={openRow} sort={sort} ctx={ctx} rich={settings.richRows} />}
          </section>
        )}

        {list.idle.length > 0 && (
          <section data-section="idle" className="mt-6">
            <h2
              style={vt("g-idle")}
              {...foldProps("idle", folds.isOpen("idle"), folds.toggle)}
              className={`${PAST_GUTTER} mb-1 text-xs font-bold uppercase tracking-widest text-code-dim`}
            >
              <FoldMark open={folds.isOpen("idle")} />
              <span className="mr-2 inline-block h-2.5 w-2.5 bg-code-dark align-middle" />
              Idle [{list.idle.length}]
            </h2>
            {folds.isOpen("idle") && <SessionTable name="idle" sessions={sorted(list.idle)} now={now} leaving={leaving} onOpen={openRow} sort={sort} ctx={ctx} rich={settings.richRows} />}
          </section>
        )}

        {list.closed.length > 0 && (
          <section data-section="closed" className="mt-4">
            <h2
              style={vt("g-closed")}
              {...foldProps("closed", folds.isOpen("closed"), folds.toggle)}
              className={`${PAST_GUTTER} mb-1 text-xs font-bold uppercase tracking-widest text-code-dim`}
            >
              <FoldMark open={folds.isOpen("closed")} />
              <span className="mr-2 inline-block h-2.5 w-2.5 border border-code-dim align-middle" />
              Closed, last 24h [{list.closed.length}]
            </h2>
            {folds.isOpen("closed") && <SessionTable name="closed" sessions={sorted(list.closed)} now={now} leaving={leaving} onOpen={openRow} sort={sort} ctx={ctx} rich={settings.richRows} />}
          </section>
        )}
      </div>

      {hud && (
        <>
          <HudLeftRail
            onFilter={() => filterBox.current?.focus()}
            onSettings={() => setSettingsOpen(true)}
            onKeys={keys.showHelp}
            onMatrix={() => void changeSetting("theme", "matrix")}
          />
          <HudBottom sessions={everyone} now={now} onOpen={openRow}>
            {operatorStrip}
          </HudBottom>
        </>
      )}

      {/* The cockpit shows it in the central viewport. Other themes slide it over the page. */}
      <div className={hud && openSession ? "hud-view-slot" : undefined}>
        {openSession && (
          <SessionDetail
            key={openSession.id}
            session={openSession}
            onClose={close}
            autoFocus={!byKey}
            decisions={pending
              .filter((p) => p.sessionId === openSession.id)
              .map((p) => (
                <PendingCard key={p.id} p={p} now={now} onDecide={(b, a) => void decide(p.id, b, a)} />
              ))}
          />
        )}
      </div>
      {keys.overlay}
      <KinStyle id={hoverId ?? openId ?? keys.selected} />
    </main>
    </KinContext.Provider>
  );
}
