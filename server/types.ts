export type SessionStatus = "waiting" | "failing" | "working" | "done" | "blocked" | "idle" | "closed";

export interface Session {
  id: string;
  cwd: string;
  project: string;
  /**
   * The repo the folder belongs to, named after its main checkout, so a worktree reads the same
   * wherever it lives (repo/.worktrees/x, repo/.claude/worktrees/x, a sibling repo-x). Null outside git.
   */
  repo: string | null;
  branch: string | null;
  /** Claude Code's AI title for the session. Set once near the start, never updated. */
  title: string | null;
  /** The name you gave it with /rename. Wins over the AI title, and only you change it. */
  customTitle: string | null;
  /** What it's working on lately, a few words from the next-action model. Changes as it goes. */
  topic: string | null;
  /** Your last few messages, newest last, for finding it again with the filter. */
  recentPrompts: string[];
  lastPrompt: string | null;
  /** Tail of Claude's last message, where the question or ask usually sits. */
  lastReply: string | null;
  /** The concrete step Claude asked the user to take, pulled from its last message. */
  nextAction: string | null;
  /** Link to open for the next action (only links found in the message or built from its PR numbers). */
  nextUrl: string | null;
  /** Exact replies Claude offered the user to type back, in the order it offered them. */
  nextSays: string[];
  /** Roughly how long the user needs to understand and decide the ask. Null until estimated. */
  effort: Effort | null;
  /** True while the next action is still being worked out. */
  nextLoading: boolean;
  /** A Claude process for this session is running, so the operator can type a reply into it. */
  live: boolean;
  /** Where its live Claude runs: a tmux pane, else a tty taken to be iTerm. Null when not live or no tty. */
  terminal: "iterm" | "tmux" | null;
  /** What the session is waiting on outside the user (CI, a deploy, a review), when status is "blocked". */
  blockedOn: string | null;
  /** Shortcut cards and PRs this session is about, with their titles. */
  refs: Ref[];
  /** Every worktree it worked in, the one it's in now last. Empty until looked up. */
  worktrees: Worktree[];
  /** Sessions this one is tied to: the one that made its branch, the ones it made branches for, or ones on the same card. */
  related: Related[];
  /** URL prefixes a card or issue number is appended to, so any mention can link out. */
  refLinks: RefLinks;
  /** The main branch, when the session's branch went into it as a local merge commit (no PR). Closed sessions only. */
  mergedInto: string | null;
  status: SessionStatus;
  statusDetail: string;
  /** "operator" for the session started with `sop operator`, which runs the others. */
  role: "operator" | null;
  /** How the transcript's last turn ended, whatever the status says now. Null for hook-only sessions. */
  turnEnd: "finished" | "mid-turn" | "failing" | null;
  /** Set while you've put it off: no nudges, no notifications, listed under Paused. */
  paused: Pause | null;
  /** When the transcript began. Null for hook-only sessions. */
  startedAt: string | null;
  lastActivity: string;
}

/** Time to deal with an ask: reading, weighing and deciding, not the click. */
export interface Effort {
  minutes: number;
  /** A few words on what takes the time, e.g. "weigh 3 options", "review 400-line diff". */
  why: string;
}

export interface Pause {
  /** When it comes back on its own. Null: when you unpause it. */
  until: string | null;
  since: string;
}

export interface RefLinks {
  shortcut: string | null;
  github: string | null;
}

/**
 * How another session is tied to this one. "started-by": that session made the branch this one
 * works on (git worktree add -b, sop start --worktree). "started": the other way round.
 * "same-card": both work on a card, and neither started the other.
 */
export interface Related {
  id: string;
  kind: "started-by" | "started" | "same-card";
}

/** A checkout a session worked in: a worktree, or the repo's main checkout. */
export interface Worktree {
  path: string;
  /** Named after its main checkout, like Session.repo. */
  repo: string | null;
  /** The last branch it was on there. */
  branch: string | null;
  /** The session is in it now. */
  current: boolean;
  /** Gone from disk, usually cleaned up. */
  gone: boolean;
}

export type Ci = "passing" | "failing" | "pending";

export interface Ref {
  tracker: "shortcut" | "github";
  kind: "card" | "issue" | "pr";
  id: number;
  /** How it's written in text: sc-123, #123, PR #123. */
  label: string;
  title: string;
  url: string;
  /** card: its Shortcut workflow state, lowercased (build, test, released). issue: open | closed. pr: open | draft | merged | closed. */
  state: string;
  /** "own": a card or PR of a branch it worked on, or a PR it opened. "mention": named in its messages. */
  source: "own" | "mention";
  /** Belongs to the branch the session is on now. */
  current: boolean;
  /** GitHub "owner/name", when it isn't the session's own repo. */
  repo?: string;
  /** PRs: the branch it merges into, and its own. Orders a stack of PRs. */
  base?: string;
  head?: string;
  /** PRs: how its checks are doing. Absent when it has none or it's a mention. */
  ci?: Ci;
  /** How many times Claude named it in the session (recent transcript). */
  mentions: number;
}

export interface PendingDecision {
  id: string;
  sessionId: string;
  cwd: string;
  toolName: string;
  summary: string;
  toolInput: unknown;
  /** What the call is for: a Bash command's description, a Read's line range. */
  detail: string | null;
  /** Claude Code's suggested rules for "Yes, and don't ask again", sent back as-is on allow. */
  suggestions: PermissionUpdate[];
  /** Null until the model has looked at it. */
  effort: Effort | null;
  createdAt: string;
  expiresAt: string;
}

/** One of Claude Code's permission updates (addRules, setMode, addDirectories, ...). */
export interface PermissionUpdate {
  type: string;
  rules?: { toolName: string; ruleContent?: string }[];
  behavior?: string;
  mode?: string;
  directories?: string[];
  destination?: string;
}

export interface OperatorState {
  pending: PendingDecision[];
  sessions: Session[];
  points: Points;
}

/** ~/.config/session-operator/settings.json. Every key is on/off. */
export const THEMES = ["matrix", "hud"] as const;
export type Theme = (typeof THEMES)[number];

export interface Settings {
  /** How the deck looks: the Matrix rain or the retro cockpit. */
  theme: Theme;
  /** The rain behind the deck. */
  rain: boolean;
  /** ALL CLEAR when nothing needs you, and the rain slows. */
  allClear: boolean;
  /** A purple burst and a banner when something ships. */
  shipped: boolean;
  /** A row falls apart into glyphs when you answer it. */
  dissolve: boolean;
  /** The score in the header and +N as you earn it. Points are still logged with this off. */
  points: boolean;
  /** The radar beside the operator in Matrix. The cockpit always has its own. */
  radar: boolean;
  /** Session rows on two lines: branch and what it's doing now under the name. Off: one dense line. */
  richRows: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "matrix",
  rain: true,
  allClear: true,
  shipped: true,
  dissolve: true,
  points: true,
  radar: true,
  richRows: false,
};

export type PointKind = "answered" | "approved" | "shipped";

export interface PointEvent {
  id: string;
  at: string;
  kind: PointKind;
  points: number;
  /** A session's name, or for "shipped" what shipped. */
  label: string;
}

export interface Points {
  total: number;
  today: number;
  /** The last few events, oldest first. The deck plays the ones it hasn't seen. */
  recent: PointEvent[];
}

export type Behavior = "allow" | "deny";

export interface FeedItem {
  kind: "user" | "assistant" | "tool" | "error" | "skill" | "agent";
  /**
   * For a skill, its name (and the args Claude passed it), with the markdown it loaded in `body`.
   * For an agent, who sent it, with what they said in `body`.
   */
  text: string;
  body?: string;
  at: string | null;
}

/** One thing a session left behind that ending it can clean up. */
export interface CleanupItem {
  /** "pid:<n>", "worktree", "branch" or "scratch". */
  id: string;
  kind: "process" | "worktree" | "branch" | "scratch";
  label: string;
  /** Why it's safe, or why it isn't offered. */
  detail: string;
  available: boolean;
  /** Ticked when the checklist opens. */
  defaultOn: boolean;
}

export interface CleanupResult {
  id: string;
  ok: boolean;
  error?: string;
}
