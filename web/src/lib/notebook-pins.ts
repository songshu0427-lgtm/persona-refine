// Per-conversation message bookmarks ("书签") for the Notebook card, persisted in localStorage
// and exposed reactively via useSyncExternalStore.
import { useSyncExternalStore } from "react";
import { plainMarkdown } from "./plain-markdown";

export interface NotebookPin {
  /** Transcript item ID or message ID (`itemId` / `messageId`). */
  id: string;
  summary: string;
  isUser: boolean;
  ts?: string;
  pinnedAt: string;
}

const KEY_PREFIX = "persona.notebook.pins.v1:";
const MAX_PINS = 100;
const EMPTY: readonly NotebookPin[] = [];

const cache = new Map<string, NotebookPin[]>();
const listeners = new Map<string, Set<() => void>>();

function storageKey(sid: string): string {
  return `${KEY_PREFIX}${sid}`;
}

function readStored(sid: string): NotebookPin[] {
  if (!sid) return [];
  const hit = cache.get(sid);
  if (hit) return hit;
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(storageKey(sid)) : null;
    if (!raw) {
      cache.set(sid, []);
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      cache.set(sid, []);
      return [];
    }
    const list: NotebookPin[] = parsed
      .filter((x): x is NotebookPin => Boolean(x && typeof x.id === "string" && typeof x.summary === "string"))
      .slice(0, MAX_PINS);
    cache.set(sid, list);
    return list;
  } catch {
    cache.set(sid, []);
    return [];
  }
}

function writeStored(sid: string, next: NotebookPin[]): void {
  const trimmed = next.slice(0, MAX_PINS);
  cache.set(sid, trimmed);
  try {
    if (typeof localStorage !== "undefined") {
      if (trimmed.length === 0) localStorage.removeItem(storageKey(sid));
      else localStorage.setItem(storageKey(sid), JSON.stringify(trimmed));
    }
  } catch {
    // ignore storage quota failures
  }
  listeners.get(sid)?.forEach((fn) => fn());
}

export function getPins(sid: string): readonly NotebookPin[] {
  if (!sid) return EMPTY;
  return readStored(sid);
}

export function hasPin(sid: string, id: string): boolean {
  if (!sid || !id) return false;
  return readStored(sid).some((p) => p.id === id);
}

export function summarizePinText(text: string): string {
  const plain = plainMarkdown(text).replace(/\s+/g, " ").trim();
  return (plain || "书签消息").slice(0, 96);
}

/** Toggles a bookmark on `id`; returns true if now bookmarked, false if removed. */
export function togglePin(sid: string, input: { id: string; text: string; isUser: boolean; ts?: string }): boolean {
  if (!sid || !input.id) return false;
  const list = readStored(sid);
  if (list.some((p) => p.id === input.id)) {
    writeStored(sid, list.filter((p) => p.id !== input.id));
    return false;
  }
  const entry: NotebookPin = {
    id: input.id,
    summary: summarizePinText(input.text),
    isUser: input.isUser,
    ts: input.ts,
    pinnedAt: new Date().toISOString(),
  };
  writeStored(sid, [entry, ...list]);
  return true;
}

export function removePin(sid: string, id: string): void {
  if (!sid || !id) return;
  const list = readStored(sid);
  if (!list.some((p) => p.id === id)) return;
  writeStored(sid, list.filter((p) => p.id !== id));
}

export function subscribePins(sid: string, listener: () => void): () => void {
  if (!sid) return () => {};
  let set = listeners.get(sid);
  if (!set) {
    set = new Set();
    listeners.set(sid, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) listeners.delete(sid);
  };
}

export function useNotebookPins(sid: string): readonly NotebookPin[] {
  return useSyncExternalStore(
    (l) => subscribePins(sid, l),
    () => getPins(sid),
    () => EMPTY,
  );
}

export type PinTimeGroup = "today" | "yesterday" | "week" | "earlier";

export function pinTimeInfo(iso: string | undefined, grouped: boolean, now = new Date()): { group: PinTimeGroup; label: string } {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return { group: "earlier", label: "" };
  const y = now.getFullYear(), m = now.getMonth(), day = now.getDate();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const todayStart = new Date(y, m, day);
  if (d >= todayStart) return { group: "today", label: hm };
  const yesterdayStart = new Date(y, m, day - 1);
  if (d >= yesterdayStart) return { group: "yesterday", label: grouped ? hm : "昨天" };
  const weekOffset = (now.getDay() + 6) % 7;
  const weekStart = new Date(y, m, day - weekOffset);
  if (d >= weekStart) {
    const wds = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    return { group: "week", label: wds[d.getDay()] };
  }
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return { group: "earlier", label: d.getFullYear() === y ? md : `${d.getFullYear()}/${md}` };
}

/** Test helper: clears in-memory cache (does not touch localStorage). */
export function resetPinsCacheForTests(): void {
  cache.clear();
}
