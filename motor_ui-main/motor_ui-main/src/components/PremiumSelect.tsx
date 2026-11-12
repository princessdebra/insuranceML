import { ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

// Searchable dropdown that follows the app theme (replaces the browser's native
// <select> list). Keyboard: type to filter, up/down to move, Enter to pick, Esc to close.

export type PremiumOption = {
  value: string;
  label: string;
  sub?: string;
  meta?: string;                      // right-aligned (distance, date ...)
  badge?: { text: string; tone?: "good" | "warn" | "bad" | "neutral" };
  icon?: string;                      // material symbol
  group?: string;
};

const TONE: Record<string, string> = {
  good: "bg-emerald-100 text-emerald-800 border-emerald-200",
  warn: "bg-amber-100 text-amber-800 border-amber-200",
  bad: "bg-red-100 text-red-800 border-red-200",
  neutral: "bg-muted text-muted-foreground border-border",
};

export default function PremiumSelect({
  options, value, onChange, placeholder = "Select…", searchPlaceholder = "Search…", emptyText = "Nothing matches.",
  disabled, className = "", leadingIcon = "unfold_more", maxHeight = 340, compact = false, searchable = true, minPanelWidth = 0,
}: {
  options: PremiumOption[]; value: string; onChange: (v: string) => void; placeholder?: string; searchPlaceholder?: string;
  emptyText?: string; disabled?: boolean; className?: string; leadingIcon?: string; maxHeight?: number;
  /** Pill-shaped trigger sized to its content, for filter bars. */
  compact?: boolean; searchable?: boolean; minPanelWidth?: number;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxH: number; up: boolean } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const selected = options.find((o) => o.value === value) || null;
  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    if (!ql) return options;
    return options.filter((o) => `${o.label} ${o.sub || ""} ${o.meta || ""}`.toLowerCase().includes(ql));
  }, [options, q]);

  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 220 && above > below;
    const room = Math.max(160, Math.min(maxHeight + 56, up ? above : below));
    setPos({ left: r.left, width: Math.max(r.width, minPanelWidth), top: up ? r.top - 6 : r.bottom + 6, maxH: room, up });
  };

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const on = () => place();
    window.addEventListener("resize", on);
    window.addEventListener("scroll", on, true);
    return () => { window.removeEventListener("resize", on); window.removeEventListener("scroll", on, true); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!btnRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [open]);

  useEffect(() => {
    if (open) {
      setQ("");
      setActive(Math.max(0, options.findIndex((o) => o.value === value)));
      setTimeout(() => (searchable ? searchRef.current : panelRef.current)?.focus(), 0);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setActive(0); }, [q]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const pick = (o: PremiumOption) => { onChange(o.value); setOpen(false); btnRef.current?.focus(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(filtered.length - 1, a + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (filtered[active]) pick(filtered[active]); }
    else if (e.key === "Escape") { e.preventDefault(); setOpen(false); btnRef.current?.focus(); }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { e.preventDefault(); setOpen(true); } }}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`group ${compact ? "w-auto min-h-[38px] rounded-full gap-2 pl-4 pr-2.5 py-1.5" : "w-full min-h-[44px] rounded-xl gap-3 px-3.5 py-2"} flex items-center border bg-background text-left transition-all outline-none
          ${open ? "border-primary ring-2 ring-primary/20" : "border-border hover:border-primary/50"} disabled:opacity-60 ${className}`}
      >
        {selected?.icon && <span className="material-symbols-outlined text-primary text-[20px]">{selected.icon}</span>}
        <span className="min-w-0 flex-1">
          {selected ? (
            <>
              <span className="block text-sm font-semibold text-foreground truncate">{selected.label}</span>
              {selected.sub && <span className="block text-[11px] text-muted-foreground truncate">{selected.sub}</span>}
            </>
          ) : <span className="block text-sm text-muted-foreground">{placeholder}</span>}
        </span>
        {selected?.badge && <span className={`hidden sm:inline text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${TONE[selected.badge.tone || "neutral"]}`}>{selected.badge.text}</span>}
        {selected?.meta && <span className="hidden sm:inline text-[11px] font-bold text-primary tabular-nums">{selected.meta}</span>}
        <span className={`material-symbols-outlined text-muted-foreground text-[20px] transition-transform ${open ? "rotate-180" : ""}`}>{open ? "expand_more" : leadingIcon === "unfold_more" ? "expand_more" : leadingIcon}</span>
      </button>

      {open && pos && createPortal(
        <div
          ref={panelRef}
          style={{ position: "fixed", left: pos.left, width: pos.width, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }), maxHeight: pos.maxH, zIndex: 200 }}
          className="flex flex-col rounded-xl border border-border bg-card shadow-2xl shadow-black/15 overflow-hidden outline-none animate-in fade-in zoom-in-95 duration-100"
          onKeyDown={onKey}
          tabIndex={-1}
        >
          {searchable && <div className="p-2 border-b border-border">
            <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-2.5">
              <span className="material-symbols-outlined text-muted-foreground text-[18px]">search</span>
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={searchPlaceholder}
                className="w-full bg-transparent py-2 text-sm outline-none placeholder:text-muted-foreground"
              />
              {q && <button type="button" onClick={() => setQ("")} className="text-muted-foreground hover:text-foreground"><span className="material-symbols-outlined text-[16px]">close</span></button>}
            </div>
          </div>}
          <div ref={listRef} role="listbox" className="overflow-y-auto p-1.5 flex-1">
            {filtered.length === 0 && <p className="px-3 py-6 text-center text-xs text-muted-foreground">{emptyText}</p>}
            {filtered.map((o, i) => {
              const isSel = o.value === value;
              const newGroup = o.group && o.group !== filtered[i - 1]?.group;
              return (
                <div key={o.value}>
                  {newGroup && <p className="px-3 pt-2 pb-1 text-[10px] font-black uppercase tracking-wider text-muted-foreground">{o.group}</p>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    data-idx={i}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(o)}
                    className={`w-full flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors ${i === active ? "bg-primary/10" : ""}`}
                  >
                    {o.icon && <span className="material-symbols-outlined text-primary text-[20px]">{o.icon}</span>}
                    <span className="min-w-0 flex-1">
                      <span className={`block text-sm truncate ${isSel ? "font-black text-primary" : "font-semibold text-foreground"}`}>{o.label}</span>
                      {o.sub && <span className="block text-[11px] text-muted-foreground truncate">{o.sub}</span>}
                    </span>
                    {o.badge && <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border shrink-0 ${TONE[o.badge.tone || "neutral"]}`}>{o.badge.text}</span>}
                    {o.meta && <span className="text-[11px] font-bold text-muted-foreground tabular-nums shrink-0">{o.meta}</span>}
                    {isSel && <span className="material-symbols-outlined text-primary text-[18px] shrink-0">check</span>}
                  </button>
                </div>
              );
            })}
          </div>
          {searchable && <div className="px-3 py-1.5 border-t border-border text-[10px] text-muted-foreground flex justify-between bg-muted/30">
            <span>{filtered.length} of {options.length}</span>
            <span className="hidden sm:inline">↑↓ to move · Enter to select · Esc to close</span>
          </div>}
        </div>,
        document.body,
      )}
    </>
  );
}

export type { ReactNode };
