import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Place } from "./sessions.ts";
import type { Ci, Ref, RefLinks, Worktree } from "./types.ts";

const run = promisify(execFile);

const MISS_TTL_MS = 60 * 1000;

/**
 * One issue tracker. Each one finds its ids in Claude's text (and maybe the branch name) and
 * looks them up. Mention counts are keyed "<tracker>:<id>".
 */
interface Tracker {
  name: Ref["tracker"];
  /** Matches an id in free text; group 1 is the number. */
  mention: RegExp;
  /** Ids the branch name says the session is about. */
  fromBranch(branch: string): number[];
  ttl: number;
  /** Cache key for one id, or null when this session can't look it up (no GitHub repo). */
  key(id: number, repo: string | null): string | null;
  load(id: number, repo: string | null): Promise<Ref | null>;
}

// Shortcut: SHORTCUT_API_TOKEN only. Read-only GETs, never logged.
const SHORTCUT_API = "https://api.app.shortcut.com/api/v3";
const CARD_RE = /\bsc-(\d{2,6})\b/gi;

// Workflow state id -> name ("Build", "Test", "Released"), fetched once.
let statesPromise: Promise<Map<number, string>> | null = null;
function workflowStates(token: string): Promise<Map<number, string>> {
  statesPromise ??= fetch(`${SHORTCUT_API}/workflows`, { headers: { "Shortcut-Token": token } })
    .then(async (res) => {
      const flows = (await res.json()) as { states?: { id: number; name: string }[] }[];
      return new Map(flows.flatMap((f) => f.states ?? []).map((st) => [st.id, st.name]));
    })
    .catch(() => {
      statesPromise = null;
      return new Map();
    });
  return statesPromise;
}

const shortcut: Tracker = {
  name: "shortcut",
  mention: CARD_RE,
  fromBranch: (branch) => [...branch.matchAll(CARD_RE)].map((m) => Number(m[1])),
  ttl: 10 * 60 * 1000,
  key: (id) => (process.env.SHORTCUT_API_TOKEN ? String(id) : null),
  async load(id) {
    const token = process.env.SHORTCUT_API_TOKEN;
    if (!token) return null;
    const res = await fetch(`${SHORTCUT_API}/stories/${id}`, { headers: { "Shortcut-Token": token } });
    if (!res.ok) return null;
    const s = (await res.json()) as {
      name?: string;
      app_url?: string;
      completed?: boolean;
      started?: boolean;
      workflow_state_id?: number;
    };
    if (!s.name || !s.app_url) return null;
    const stateName = s.workflow_state_id ? (await workflowStates(token)).get(s.workflow_state_id) : undefined;
    return {
      tracker: "shortcut",
      kind: "card",
      label: `sc-${id}`,
      source: "own",
      current: false,
      mentions: 0,
      id,
      title: s.name,
      url: s.app_url,
      state: stateName?.toLowerCase() ?? (s.completed ? "done" : s.started ? "started" : "unstarted"),
    };
  },
};

// GitHub: issues and PRs share one number space, and the issues endpoint returns both.
const GH_RE = /(?:\bPR\s*#?|\bpull\/|\bissues\/|(?<![\w/])#)(\d{3,6})\b/gi;

interface GhIssue {
  number: number;
  title: string;
  html_url: string;
  state: string;
  draft?: boolean;
  pull_request?: { merged_at: string | null };
}

function githubRef(i: GhIssue): Ref {
  const pr = !!i.pull_request;
  const state = pr && i.pull_request?.merged_at ? "merged" : pr && i.draft && i.state === "open" ? "draft" : i.state;
  return {
    tracker: "github",
    kind: pr ? "pr" : "issue",
    label: pr ? `PR #${i.number}` : `#${i.number}`,
    source: "own",
    current: false,
    mentions: 0,
    id: i.number,
    title: i.title,
    url: i.html_url,
    state,
  };
}

const github: Tracker = {
  name: "github",
  mention: GH_RE,
  fromBranch: () => [],
  ttl: 2 * 60 * 1000,
  key: (id, repo) => (repo ? `${repo}#${id}` : null),
  async load(id, repo) {
    if (!repo) return null;
    const { stdout } = await run("gh", ["api", `repos/${repo}/issues/${id}`], { timeout: 15_000 });
    return githubRef(JSON.parse(stdout) as GhIssue);
  },
};

const TRACKERS = [shortcut, github];

// A PR with its branches and checks. The issues endpoint has neither.
const PR_FIELDS = "number,title,url,state,isDraft,mergedAt,baseRefName,headRefName,statusCheckRollup";

interface GhPr {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  statusCheckRollup?: { status?: string; conclusion?: string; state?: string }[];
}

const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

function ciOf(checks: GhPr["statusCheckRollup"]): Ci | undefined {
  if (!checks?.length) return undefined;
  // A check run has status and conclusion; a commit status only has state.
  if (checks.some((c) => FAILED.has(c.conclusion ?? "") || FAILED.has(c.state ?? ""))) return "failing";
  if (checks.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED")) return "pending";
  return "passing";
}

function prRef(p: GhPr): Ref {
  const state = p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : p.isDraft ? "draft" : "open";
  return {
    tracker: "github",
    kind: "pr",
    label: `PR #${p.number}`,
    source: "own",
    current: false,
    mentions: 0,
    id: p.number,
    title: p.title,
    url: p.url,
    state,
    base: p.baseRefName,
    head: p.headRefName,
    ci: state === "open" || state === "draft" ? ciOf(p.statusCheckRollup) : undefined,
  };
}

async function loadPr(repo: string, id: number): Promise<Ref | null> {
  const { stdout } = await run("gh", ["pr", "view", String(id), "-R", repo, "--json", PR_FIELDS], { timeout: 15_000 });
  return prRef(JSON.parse(stdout) as GhPr);
}

// A merged or closed PR won't change; an open one is checked often for its CI.
const prTtl = (r: Ref) => (r.state === "merged" || r.state === "closed" ? 30 * 60 * 1000 : github.ttl);

// The workspace slug in Shortcut's app URLs, fetched once.
let slugPromise: Promise<string | null> | null = null;
function shortcutSlug(): Promise<string | null> {
  const token = process.env.SHORTCUT_API_TOKEN;
  if (!token) return Promise.resolve(null);
  slugPromise ??= fetch(`${SHORTCUT_API}/member`, { headers: { "Shortcut-Token": token } })
    .then(async (res) => ((await res.json()) as { workspace2?: { url_slug?: string } }).workspace2?.url_slug ?? null)
    .then((slug) => {
      if (!slug) slugPromise = null;
      return slug;
    })
    .catch(() => {
      slugPromise = null;
      return null;
    });
  return slugPromise;
}

/** Where a bare sc-123 or #123 in this session's text points. GitHub sends issue URLs on to the PR. */
export async function refLinks(cwd: string): Promise<RefLinks> {
  const [repo, slug] = await Promise.all([githubRepo(cwd), shortcutSlug()]);
  return {
    shortcut: slug && `https://app.shortcut.com/${slug}/story/`,
    github: repo && `https://github.com/${repo}/issues/`,
  };
}

/** Tallies tracker mentions in one message into counts keyed "<tracker>:<id>". */
export function countMentions(text: string, counts: Map<string, number>) {
  for (const t of TRACKERS) {
    for (const m of text.matchAll(t.mention)) {
      const k = `${t.name}:${m[1]}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
}

function top(counts: Map<string, number>, tracker: Ref["tracker"], n: number): number[] {
  return [...counts]
    .filter(([k]) => k.startsWith(`${tracker}:`))
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k]) => Number(k.slice(tracker.length + 1)));
}

interface Cached<T> {
  at: number;
  value: T | null;
  ttl: number;
}

const roots = new Map<string, Promise<string>>();

/**
 * The worktree a folder is in, so a session that cd'd into packages/core still reads as one
 * checkout. A folder that's gone is cut back to its .worktrees/<name>.
 */
function worktreeRoot(cwd: string): Promise<string> {
  let root = roots.get(cwd);
  if (!root) {
    root = (async () => {
      const cut = cwd.match(/^(.*?\/(?:\.claude\/)?\.?worktrees\/[^/]+)/)?.[1];
      if (!existsSync(cwd)) return cut ?? cwd;
      try {
        const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
        return stdout.trim() || cwd;
      } catch {
        return cut ?? cwd;
      }
    })();
    roots.set(cwd, root);
  }
  return root;
}

/** One place per checkout and branch, folders inside a checkout folded into it. Oldest first. */
async function checkouts(places: Place[]): Promise<Place[]> {
  const out = new Map<string, Place>();
  for (const p of places) {
    const cwd = await worktreeRoot(p.cwd);
    const k = `${cwd}\0${p.branch ?? ""}`;
    out.delete(k);
    out.set(k, { cwd, branch: p.branch });
  }
  return [...out.values()];
}

/** The worktrees a session worked in, the current one last. */
export async function worktreesFor(cwd: string, places: Place[]): Promise<Worktree[]> {
  const here = await worktreeRoot(cwd);
  const byPath = new Map<string, Place>();
  // A folder with no branch is outside git (~/code), or a checkout it only passed through.
  for (const p of (await checkouts(places)).filter((p) => p.branch || p.cwd === here)) {
    byPath.delete(p.cwd);
    byPath.set(p.cwd, p);
  }
  if (!byPath.has(here)) byPath.set(here, { cwd: here, branch: null });
  const current = byPath.get(here)!;
  byPath.delete(here);
  byPath.set(here, current);
  return Promise.all(
    [...byPath.values()].map(async (p) => ({
      path: p.cwd,
      repo: await repoName(p.cwd),
      branch: p.branch,
      current: p.cwd === here,
      gone: !existsSync(p.cwd),
    })),
  );
}

const cache = new Map<string, Cached<Ref>>();
const merges = new Map<string, Cached<string>>();
const repos = new Map<string, string | null>();
const repoDirs = new Map<string, Promise<string | null>>();
const inflight = new Set<string>();

async function commonDir(dir: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return dirname(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * The main checkout behind a session's folder. A session that removed its own worktree leaves
 * a cwd that's gone, so look for the repo it lived in: the nearest folder still there
 * (repo/.worktrees/x), then a sibling named by dropping the worktree's suffix (repo-x).
 */
function repoDir(cwd: string): Promise<string | null> {
  let dir = repoDirs.get(cwd);
  if (!dir) {
    dir = (async () => {
      if (existsSync(cwd)) return commonDir(cwd);
      let up = dirname(cwd);
      while (!existsSync(up)) up = dirname(up);
      const parts = basename(cwd).split("-");
      for (let n = parts.length - 1; n > 0; n--) {
        const sibling = join(dirname(cwd), parts.slice(0, n).join("-"));
        if (existsSync(sibling)) return commonDir(sibling);
      }
      return commonDir(up);
    })();
    repoDirs.set(cwd, dir);
  }
  return dir;
}

/** The name of the main checkout behind `cwd`: the same for every worktree of a repo. */
export async function repoName(cwd: string): Promise<string | null> {
  const dir = await repoDir(cwd);
  return dir ? basename(dir) : null;
}

async function githubRepo(cwd: string): Promise<string | null> {
  if (repos.has(cwd)) return repos.get(cwd) ?? null;
  let repo: string | null = null;
  const dir = await repoDir(cwd);
  try {
    if (dir) {
      const { stdout } = await run("git", ["-C", dir, "remote", "get-url", "origin"]);
      repo = stdout.trim().match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1] ?? null;
    }
  } catch {
    // no origin
  }
  repos.set(cwd, repo);
  return repo;
}

function fresh<T>(c: Cached<T> | undefined): c is Cached<T> {
  return !!c && Date.now() - c.at < c.ttl;
}

// Fire-and-forget fill; the next state build picks the result up.
function fill<T>(
  store: Map<string, Cached<T>>,
  key: string,
  ttl: number | ((value: T) => number),
  load: () => Promise<T | null>,
  onReady: () => void,
) {
  if (fresh(store.get(key)) || inflight.has(key)) return;
  inflight.add(key);
  load()
    .catch(() => null)
    .then((value) => {
      store.set(key, { at: Date.now(), value, ttl: value ? (typeof ttl === "function" ? ttl(value) : ttl) : MISS_TTL_MS });
      inflight.delete(key);
      onReady();
    });
}

async function loadLocalMerge(dir: string, branch: string): Promise<string | null> {
  for (const main of ["main", "master"]) {
    try {
      await run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", main]);
    } catch {
      continue;
    }
    const { stdout } = await run("git", [
      "-C", dir, "log", main, "--first-parent", "--merges", "--fixed-strings",
      "--grep", `Merge branch '${branch}'`, "--format=%h", "-1",
    ]);
    return stdout.trim() ? main : null;
  }
  return null;
}

/**
 * The main branch, when this session's branch went into it as a local merge commit
 * ("Merge branch 'x'"). Works after the branch is deleted, which a cleaned-up session does.
 */
export async function mergedInto(cwd: string, branch: string | null, onReady: () => void): Promise<string | null> {
  if (!branch || branch === "main" || branch === "master") return null;
  const dir = await repoDir(cwd);
  if (!dir) return null;
  const key = `merge:${dir}#${branch}`;
  fill(merges, key, 2 * 60 * 1000, () => loadLocalMerge(dir, branch), onReady);
  return merges.get(key)?.value ?? null;
}

async function loadBranchPr(repo: string, branch: string): Promise<Ref | null> {
  const { stdout } = await run("gh", ["pr", "list", "-R", repo, "--head", branch, "--state", "all", "--limit", "1", "--json", PR_FIELDS], {
    timeout: 15_000,
  });
  const [p] = JSON.parse(stdout) as GhPr[];
  return p ? prRef(p) : null;
}

const MAIN = new Set(["main", "master", "HEAD"]);
const BRANCHES_LOOKED_UP = 8;

/**
 * Cards, issues and PRs a session is about: the cards and PRs of every branch it worked on and
 * the PRs it opened, then the ones Claude named most. Lookups run in the background; returns
 * what's cached now.
 */
export async function refsFor(
  cwd: string,
  branch: string | null,
  places: Place[],
  createdPrs: string[],
  counts: Map<string, number>,
  onReady: () => void,
): Promise<Ref[]> {
  const repo = await githubRepo(cwd);
  const out: Ref[] = [];
  const seen = new Set<string>();
  const add = (r: Ref | null | undefined, source: Ref["source"], from: string | null = repo) => {
    const k = r && `${r.tracker}:${r.tracker === "github" ? `${from}#` : ""}${r.id}`;
    if (!r || !k || seen.has(k)) return;
    seen.add(k);
    const foreign = r.tracker === "github" && from !== repo && from ? from : undefined;
    out.push({ ...r, source, repo: foreign, mentions: foreign ? 0 : (counts.get(`${r.tracker}:${r.id}`) ?? 0) });
  };

  // Newest branch first, so the one it's on now leads. Each branch's PR is looked up by head ref.
  const worked = (await checkouts(places)).filter((p) => p.branch && !MAIN.has(p.branch)).reverse();
  if (branch && !MAIN.has(branch) && !worked.some((p) => p.branch === branch)) worked.unshift({ cwd, branch });
  const branches: { repo: string | null; branch: string }[] = [];
  for (const p of worked) {
    const r = await githubRepo(p.cwd);
    if (!branches.some((b) => b.repo === r && b.branch === p.branch)) branches.push({ repo: r, branch: p.branch! });
  }
  for (const b of branches.slice(0, BRANCHES_LOOKED_UP)) {
    if (!b.repo) continue;
    const key = `branch:${b.repo}#${b.branch}`;
    fill(cache, key, prTtl, () => loadBranchPr(b.repo!, b.branch), onReady);
    add(cache.get(key)?.value, "own", b.repo);
  }
  // PRs it opened, whichever branch it was on (a stack opens several from one session).
  for (const url of createdPrs) {
    const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    if (!m) continue;
    const r = m[1]!;
    const n = m[2]!;
    const key = `pr:${r}#${n}`;
    fill(cache, key, prTtl, () => loadPr(r, Number(n)), onReady);
    add(cache.get(key)?.value, "own", r);
  }
  const branchCards = new Set(branches.flatMap((b) => shortcut.fromBranch(b.branch)));
  for (const t of TRACKERS) {
    const own = t === shortcut ? branchCards : new Set<number>();
    for (const id of new Set([...own, ...top(counts, t.name, 4)])) {
      const key = t.key(id, repo);
      if (!key) continue;
      const k = `${t.name}:${key}`;
      fill(cache, k, t.ttl, () => t.load(id, repo), onReady);
      add(cache.get(k)?.value, own.has(id) ? "own" : "mention");
    }
  }
  const now = new Set(branch ? shortcut.fromBranch(branch) : []);
  for (const r of out) r.current = r.kind === "pr" ? !!branch && r.head === branch : r.kind === "card" && now.has(r.id);
  // What it's on now leads, then the rest of its own work; mentions follow.
  const rank = (r: Ref) => (r.source === "mention" ? 2 : r.current ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b));
}
