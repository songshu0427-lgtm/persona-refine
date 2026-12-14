// Per-conversation message bookmarks ("书签") for the Notebook card, backed by the
// cross-device notebook sync store (localStorage cache + assistant `.notebook-state.json`)
// and exposed reactively via useSyncExternalStore.
import { useSyncExternalStore } from "react";
import {
  deleteSyncedPin,
  getSyncedPins,
  resetNotebookSyncForTests,
  subscribeNotebookSyncedState,
  upsertSyncedPin,
  type SyncedNotebookPin,
} from "./notebook-sync";
import { plainMarkdown } from "./plain-markdown";

export type NotebookPin = SyncedNotebookPin;

const EMPTY: readonly NotebookPin[] = [];

const cache = new Map<string, readonly NotebookPin[]>();
const listeners = new Map<string, Set<() => void>>();
let syncSubscribed = false;

function pinsEqual(a: readonly NotebookPin[] | undefined, b: readonly NotebookPin[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].summary !== b[i].summary ||
      a[i].pinnedAt !== b[i].pinnedAt ||
      a[i].ts !== b[i].ts ||
      a[i].isUser !== b[i].isUser
    ) {
      return false;
    }
  }
  return true;
}

function ensureSyncBound(): void {
  if (syncSubscribed) return;
  syncSubscribed = true;
  subscribeNotebookSyncedState(() => {
    const affectedSids = new Set<string>([...cache.keys(), ...listeners.keys()]);
    for (const sid of affectedSids) {
      const next = getSyncedPins(sid);
      const prev = cache.get(sid);
      if (!pinsEqual(prev, next)) {
        cache.set(sid, next.length ? next : EMPTY);
        listeners.get(sid)?.forEach((fn) => fn());
      }
    }
  });
}

function readStored(sid: string): readonly NotebookPin[] {
  if (!sid) return EMPTY;
  ensureSyncBound();
  const hit = cache.get(sid);
  if (hit) return hit;
  const list = getSyncedPins(sid);
  const frozen = list.length ? list : EMPTY;
  cache.set(sid, frozen);
  return frozen;
}

export function getPins(sid: string): readonly NotebookPin[] {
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
  ensureSyncBound();
  const list = readStored(sid);
  if (list.some((p) => p.id === input.id)) {
    deleteSyncedPin(sid, input.id);
    return false;
  }
  const entry: NotebookPin = {
    id: input.id,
    summary: summarizePinText(input.text),
    isUser: input.isUser,
    ...(input.ts ? { ts: input.ts } : {}),
    pinnedAt: new Date().toISOString(),
  };
  upsertSyncedPin(sid, entry);
  return true;
}

export function removePin(sid: string, id: string): void {
  if (!sid || !id) return;
  ensureSyncBound();
  deleteSyncedPin(sid, id);
}

export function subscribePins(sid: string, listener: () => void): () => void {
  if (!sid) return () => {};
  ensureSyncBound();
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
  resetNotebookSyncForTests();
}
