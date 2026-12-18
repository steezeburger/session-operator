import { sessionPlaces } from "./sessions.ts";
import type { Related, Session } from "./types.ts";

/**
 * Ties sessions together: the one that made a branch (git worktree add -b, sop start --worktree)
 * started whichever session works on it, and sessions on the same card are siblings. The
 * operator starts everything, so it's left out.
 */
export function linkSessions(sessions: Session[]) {
  const worker = sessions.filter((s) => s.role !== "operator");
  const byId = new Map(worker.map((s) => [s.id, s]));
  const links = new Map<string, Map<string, Related["kind"]>>(worker.map((s) => [s.id, new Map()]));
  const link = (from: string, to: string, kind: Related["kind"]) => {
    const mine = links.get(from);
    // A started link says more than a shared card, so it wins.
    if (mine && (!mine.has(to) || kind !== "same-card")) mine.set(to, kind);
  };

  const madeBy = new Map<string, string>();
  for (const s of worker) for (const b of sessionPlaces.get(s.id)?.spawned ?? []) if (!madeBy.has(b)) madeBy.set(b, s.id);
  for (const s of worker) {
    const branches = new Set([...(sessionPlaces.get(s.id)?.places ?? []).map((p) => p.branch), s.branch]);
    for (const b of branches) {
      const parent = b ? madeBy.get(b) : undefined;
      if (!parent || parent === s.id || !byId.has(parent)) continue;
      link(s.id, parent, "started-by");
      link(parent, s.id, "started");
    }
  }

  const onCard = new Map<number, string[]>();
  for (const s of worker) {
    for (const r of s.refs) if (r.source === "own" && r.kind === "card") onCard.set(r.id, [...(onCard.get(r.id) ?? []), s.id]);
  }
  for (const ids of onCard.values()) {
    for (const a of ids) for (const b of ids) if (a !== b) link(a, b, "same-card");
  }

  for (const s of worker) s.related = [...(links.get(s.id) ?? [])].map(([id, kind]) => ({ id, kind }));
}
