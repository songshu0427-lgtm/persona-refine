import { useState, type CSSProperties, type ReactNode } from "react";
import { withToken } from "../lib/api";
import { useItemManager, withManager } from "../lib/manager-choice";
import { cx } from "./atoms";

const PURPLE = "color-mix(in srgb, var(--accent) 55%, var(--red))";
const tint = (c: string, pct = 16) => `color-mix(in srgb, ${c} ${pct}%, transparent)`;

const MONO: CSSProperties[] = [
  { color: "var(--accent-ink)", background: "var(--accent-tint)" },
  { color: "var(--green)", background: "var(--green-tint)" },
  { color: PURPLE, background: tint(PURPLE) },
  { color: "var(--ink-2)", background: "var(--field)" },
];

function hash(s: string) {
  let h = 0;
  for (const ch of s) h = (h * 31 + (ch.codePointAt(0) ?? 0)) | 0;
  return Math.abs(h);
}

export function Monogram({ name, size = 40, square, neutral, src, manager }: { name: string; size?: number; square?: boolean; neutral?: boolean; src?: string; manager?: string }) {
  const owner = useItemManager();
  const [failed, setFailed] = useState<string>();
  const shape = square ? "rounded-[10px]" : "rounded-full";
  if (src && failed !== src) return <img src={withToken(withManager(src, manager ?? owner))} alt="" width={size} height={size} onError={() => setFailed(src)} className={cx("shrink-0 object-cover shadow-hairline", shape)} style={{ width: size, height: size }} />;
  const first = [...name.trim()][0] ?? "?";
  return (
    <span aria-hidden className={cx("flex shrink-0 items-center justify-center font-semibold", shape)} style={{ width: size, height: size, fontSize: Math.round(size * 0.4), ...(neutral ? MONO[3] : MONO[hash(name) % MONO.length]) }}>
      {first.toUpperCase()}
    </span>
  );
}

/** A toggleable filter chip. */
export function Chip({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className={cx("h-7 min-w-0 max-w-full overflow-hidden text-ellipsis rounded-control px-2.5 text-[12px] whitespace-nowrap transition-colors duration-150", on ? "bg-ink font-medium text-surface" : "bg-surface text-ink-2 shadow-btn hover:bg-hover hover:text-ink")}
    >
      {children}
    </button>
  );
}

export function Count({ n, accent }: { n: number; accent?: boolean }) {
  return (
    <span className={cx("inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[10.5px] font-semibold tabular-nums", accent ? "bg-accent text-white" : "bg-field text-ink-2")}>
      {n > 99 ? "99+" : n}
    </span>
  );
}
