import { type RefObject, useEffect, useRef, useState } from "react";

// Keyboard control for the deck. Rows carry `data-row` (a session id, or an approval's), the
// open panel carries `data-panel`, and the buttons a key answers carry `data-key` ("y", "n") or
// `data-pick` (numbered 1-9 in on-screen order). A key acts on the highlighted row, or on the
// panel while one is open, and only that one shows its hints, so a key does what its hint says.

export const OPERATOR_INPUT = "operator-input";

/** A key hint on a button. Without `k`, the button's `data-pick` number, filled in by CSS. */
export function KeyHint({ k }: { k?: string }) {
  return k ? <span className="kh">[{k}]</span> : <span className="kh kh-n" />;
}

// Vim's keys. In the list they move the highlight; in an open panel they scroll its chat, and
// J/K step to the next session.
const KEYMAP: [string, string][] = [
  ["j / k", "next / previous row; in a panel, scroll the chat"],
  ["↓ / ↑", "same as j / k"],
  ["J / K", "next / previous session, panel open or not"],
  ["gg / G", "first / last row; in a panel, top / bottom of the chat"],
  ["[[ / ]]", "in a panel, your previous / next message"],
  ["ctrl-d / ctrl-u", "half a page down / up"],
  ["ctrl-f / ctrl-b", "a page down / up"],
  ["enter", "open the row's panel (again to type), or fold a section"],
  ["h / l", "fold the row's section / unfold it"],
  ["i", "type a reply to the row or panel"],
  ["o", "operator input"],
  ["/", "filter"],
  ["y", "approve, or send picked answers"],
  ["n", "deny or skip"],
  ["1-9", "the numbered choices on the row"],
  ["esc", "leave the input; again to close the panel"],
  ["?", "this list"],
  [",", "settings"],
  ["d", "rich or compact rows"],
];

function CheatSheet({ onClose }: { onClose: () => void }) {
  if (document.documentElement.dataset.theme === "hud") {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onClick={onClose}>
        <div className="hs-window hs-keys" role="dialog" aria-label="Keys" onClick={(e) => e.stopPropagation()}>
          <h2 className="hs-title">Keys</h2>
          <div className="hs-main">
            <div className="hs-table">
              <div className="hs-head">
                <span>Key</span>
                <span>Does</span>
              </div>
              {KEYMAP.map(([k, what]) => (
                <div key={k} className="hs-row">
                  <span>{k}</span>
                  <span className="hs-does">{what}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="hs-actions">
            <p className="hs-note">letters and numbers do nothing while you type</p>
            <button type="button" className="hs-box ml-auto" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onClick={onClose}>
      <div className="glow border border-code bg-black p-4" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-2 text-xs font-bold uppercase tracking-widest">Keys</h2>
        <table className="text-sm">
          <tbody>
            {KEYMAP.map(([k, what]) => (
              <tr key={k}>
                <td className="whitespace-nowrap pr-4 font-bold text-white">{k}</td>
                <td className="text-code-dim">{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-code-dim">letters and numbers do nothing while you type</p>
      </div>
    </div>
  );
}

const visible = (el: Element) => el.getClientRects().length > 0;
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-row]")].filter(visible);
const rowEl = (id: string) => rows().find((el) => el.dataset.row === id);

// Below the pinned header, and on screen.
function reveal(el: HTMLElement, header: RefObject<HTMLElement | null>) {
  // The cockpit's list scrolls in its own viewport, and the page doesn't.
  const view = el.closest<HTMLElement>("[data-hud-view]");
  if (view) {
    const box = view.getBoundingClientRect();
    const at = el.getBoundingClientRect();
    if (at.top < box.top || at.bottom > box.bottom) view.scrollBy({ top: at.top - box.top - (box.height - at.height) / 2 });
    return;
  }
  const top = header.current?.getBoundingClientRect().bottom ?? 0;
  const r = el.getBoundingClientRect();
  if (r.top < top || r.bottom > window.innerHeight) {
    window.scrollBy({ top: r.top - top - (window.innerHeight - top - r.height) / 2 });
  }
}

/**
 * The deck's keys. `isSession` says which rows have a panel to open (lone approvals don't).
 * Returns what App draws: the highlight's style and, while it's up, the cheat sheet.
 */
export function useKeys({
  openId,
  open,
  isSession,
  filterBox,
  header,
  modalOpen,
  onSettings,
  onDensity,
}: {
  openId: string | null;
  /** Opened by key, so the panel leaves the cursor out of its reply box and j/k keep working. */
  open: (id: string) => void;
  isSession: (id: string) => boolean;
  filterBox: RefObject<HTMLInputElement | null>;
  header: RefObject<HTMLElement | null>;
  /** The settings panel is up, and takes the keys itself. */
  modalOpen: boolean;
  onSettings: () => void;
  onDensity: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  // Where the highlight was, so a row that drops out of the list hands it to its neighbour.
  const lastIndex = useRef(0);
  // When g was pressed, so a second g within the window makes gg.
  const lastG = useRef(0);
  // The same for [[ and ]]: which bracket, and when.
  const lastBracket = useRef({ key: "", at: 0 });

  // A click on a row highlights it too, so keys pick up where the mouse left off.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const row = (e.target as Element | null)?.closest?.<HTMLElement>("[data-row]");
      if (row?.dataset.row) setSelected(row.dataset.row);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  useEffect(() => {
    // Capture, so it runs before the panel's own Escape handler.
    const onKey = (e: KeyboardEvent) => {
      // Ctrl only for vim's paging keys; the browser keeps the rest.
      const paging = e.ctrlKey && /^[dufb]$/.test(e.key);
      if (e.metaKey || (e.ctrlKey && !paging) || e.altKey || e.isComposing || modalOpen || document.querySelector("[data-modal]")) return;
      const target = e.target as Element | null;
      const typing = target?.closest?.("input, textarea, select, [contenteditable]");

      if (help) {
        if (e.key === "Escape" || e.key === "?") {
          e.preventDefault();
          e.stopPropagation();
          setHelp(false);
        }
        return;
      }

      // Escape is two steps, like vim: out of the box, then out of the panel (SessionDetail
      // closes it, and skips an Escape marked handled here) or off the row.
      if (e.key === "Escape") {
        if (typing) {
          e.preventDefault();
          (target as HTMLElement).blur();
        } else if (!openId) setSelected(null);
        return;
      }
      if (typing) return;

      const list = rows();
      const cur = openId ?? selected;
      const at = cur ? list.findIndex((el) => el.dataset.row === cur) : -1;
      if (at >= 0) lastIndex.current = at;
      const go = (i: number) => {
        // With the panel open, step over rows that have no panel.
        let n = Math.max(0, Math.min(list.length - 1, i));
        const step = i < at ? -1 : 1;
        while (openId && list[n] && !isSession(list[n]!.dataset.row!)) n += step;
        const el = list[n];
        if (!el?.dataset.row) return;
        e.preventDefault();
        setSelected(el.dataset.row);
        if (openId) open(el.dataset.row);
        else reveal(el, header);
      };

      // The panel when it's open, else the highlighted row.
      const scope = openId ? document.querySelector<HTMLElement>("[data-panel]") : at >= 0 ? list[at] : null;
      const focusReply = () => {
        const box = scope?.querySelector<HTMLTextAreaElement>("textarea");
        if (!box) return;
        e.preventDefault();
        box.focus();
      };
      const press = (el: HTMLElement | null | undefined) => {
        if (!el || (el as HTMLButtonElement).disabled) return;
        e.preventDefault();
        el.click();
      };

      // The open panel's chat, which j/k and the paging keys scroll instead of moving rows.
      const chat = openId ? scope?.querySelector<HTMLElement>("[data-scroll]") : null;
      const scroll = (by: number) => {
        e.preventDefault();
        chat?.scrollBy({ top: by });
      };
      // Its row gone from the list, the highlight goes to the one now in its place.
      const next = () => go(at >= 0 ? at + 1 : selected ? lastIndex.current : 0);
      const prev = () => go(at >= 0 ? at - 1 : selected ? lastIndex.current - 1 : 0);

      if (paging) {
        const page = chat ? chat.clientHeight : window.innerHeight;
        const by = (e.key === "d" || e.key === "u" ? page / 2 : page * 0.9) * (e.key === "d" || e.key === "f" ? 1 : -1);
        if (chat) return scroll(by);
        // In the list, the highlight moves as many rows as the page would.
        const rowH = list[at]?.getBoundingClientRect().height || 24;
        const rowsBy = Math.max(1, Math.round(Math.abs(by) / rowH)) * Math.sign(by);
        return go(at >= 0 ? at + rowsBy : 0);
      }

      if (e.key !== "g") lastG.current = 0;
      if (e.key !== "[" && e.key !== "]") lastBracket.current.at = 0;
      switch (e.key) {
        case "j":
        case "ArrowDown":
          return chat ? scroll(60) : next();
        case "k":
        case "ArrowUp":
          return chat ? scroll(-60) : prev();
        case "[":
        case "]": {
          if (!chat) return;
          e.preventDefault();
          const was = lastBracket.current;
          const double = was.key === e.key && Date.now() - was.at < 600;
          lastBracket.current = { key: e.key, at: double ? 0 : Date.now() };
          if (!double) return;
          // Your own messages, by where they sit relative to the top of the chat's view.
          const top = chat.getBoundingClientRect().top;
          const mine = [...chat.querySelectorAll<HTMLElement>("[data-mine]")].map((el) => el.getBoundingClientRect().top - top);
          const to = e.key === "]" ? mine.find((y) => y > 8) : mine.filter((y) => y < -8).pop();
          if (to !== undefined) chat.scrollBy({ top: to - 4 });
          return;
        }
        case "J":
          return next();
        case "K":
          return prev();
        case "g": {
          e.preventDefault();
          const double = Date.now() - lastG.current < 600;
          lastG.current = double ? 0 : Date.now();
          if (!double) return;
          if (chat) return chat.scrollTo({ top: 0 });
          return go(0);
        }
        case "G":
          if (chat) {
            e.preventDefault();
            return chat.scrollTo({ top: chat.scrollHeight });
          }
          return go(list.length - 1);
        case "Enter":
          // A focused button or link handles its own Enter.
          if (target && target !== document.body) return;
          // Enter again, in the panel it opened: start typing.
          if (openId) return focusReply();
          if (!selected) return;
          if (isSession(selected)) {
            e.preventDefault();
            open(selected);
          } else if (selected.startsWith("section:")) press(list[at]);
          return;
        case "h": {
          // Fold the section the highlight is in, and highlight its title.
          const head = list[at]?.closest("[data-section]")?.querySelector<HTMLElement>('[data-row^="section:"]');
          if (openId || !head?.dataset.row) return;
          e.preventDefault();
          if (head.getAttribute("aria-expanded") === "true") head.click();
          setSelected(head.dataset.row);
          return;
        }
        case "l": {
          const head = list[at];
          if (openId || !selected?.startsWith("section:") || head?.getAttribute("aria-expanded") !== "false") return;
          return press(head);
        }
        case "/":
          if (openId) return;
          e.preventDefault();
          filterBox.current?.focus();
          return;
        case "o": {
          const box = document.getElementById(OPERATOR_INPUT);
          if (openId || !box) return;
          e.preventDefault();
          box.focus();
          return;
        }
        case "i":
          return focusReply();
        case "?":
          e.preventDefault();
          setHelp(true);
          return;
        case ",":
          e.preventDefault();
          onSettings();
          return;
        case "d":
          e.preventDefault();
          onDensity();
          return;
        case "y":
        case "n":
          return press(scope?.querySelector<HTMLElement>(`[data-key="${e.key}"]`));
      }
      if (/^[1-9]$/.test(e.key)) press(scope?.querySelectorAll<HTMLElement>("[data-pick]")[Number(e.key) - 1]);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openId, open, isSession, selected, help, filterBox, header, modalOpen, onSettings, onDensity]);

  // The highlighted row (or the open panel) shows its key hints.
  const scope = openId ? "[data-panel]" : selected ? `[data-row="${CSS.escape(selected)}"]` : null;
  const style = (
    <style>
      {scope && `${scope} .kh { display: inline; }`}
      {!openId && selected && `[data-row="${CSS.escape(selected)}"] { outline: var(--row-selected-outline, 2px solid #fff); outline-offset: var(--row-selected-offset, 1px); --row-name: #fff; --row-value: #fff; --row-soft: #fff; --row-band: #4a2068; }`}
    </style>
  );
  const sheet = help ? <CheatSheet onClose={() => setHelp(false)} /> : null;
  return { overlay: <>{style}{sheet}</>, showHelp: () => setHelp(true), selected };
}
