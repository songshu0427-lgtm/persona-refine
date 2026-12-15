// Cross-device sync for main-conversation Notebook ("小本本") client state:
// merges dismissed agents, remembered per-conversation agents, and message bookmarks ("书签")
// via a small LWW-CRDT JSON file (`~/.persona/assistant/tasks/.notebook-state.json`) on the
// assistant machine, with localStorage as fast local cache and seamless migration from legacy keys.
import { ApiError, api, enc } from "./api";
import type { FileContent } from "./files";

export const NOTEBOOK_STATE_FILENAME = ".notebook-state.json";

export const DISMISSED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const CONV_AGENTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PIN_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PINS_PER_CONV = 100;
export const MAX_CONV_AGENTS_PER_SCOPE = 200;

export interface SyncedNotebookPin {
  id: string;
  summary: string;
  isUser: boolean;
  ts?: string;
  pinnedAt: string;
}

export interface DismissedEntry {
  d: boolean;
  at: number;
}

export interface SyncedPinEntry {
  pin?: SyncedNotebookPin;
  deleted?: boolean;
  at: number;
}

export interface NotebookSyncedState {
  version: 1;
  convAgentsClearedAt?: number;
  dismissed: Record<string, Record<string, DismissedEntry>>;
  convAgents: Record<string, Record<string, number>>;
  pins: Record<string, Record<string, SyncedPinEntry>>;
}

const UNIFIED_STORAGE_KEY = "persona.notebook.state.v2";
const LEGACY_DISMISSED_PREFIX = "persona.notebook.dismissed.v1:";
const LEGACY_DISMISSED_KEY = "persona.notebook.dismissed.v1";
const LEGACY_CONV_AGENTS_PREFIX = "persona.notebook.conv-agents.v1:";
const LEGACY_PINS_PREFIX = "persona.notebook.pins.v1:";

export function emptyNotebookState(): NotebookSyncedState {
  return { version: 1, dismissed: {}, convAgents: {}, pins: {} };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function sanitizePin(raw: unknown): SyncedNotebookPin | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== "string" || !raw.id || typeof raw.summary !== "string") return undefined;
  return {
    id: raw.id,
    summary: raw.summary,
    isUser: Boolean(raw.isUser),
    ...(typeof raw.ts === "string" && raw.ts ? { ts: raw.ts } : {}),
    pinnedAt: typeof raw.pinnedAt === "string" && raw.pinnedAt ? raw.pinnedAt : new Date(0).toISOString(),
  };
}

/** Parses and prunes an arbitrary JSON payload into a valid `NotebookSyncedState`. */
export function parseNotebookState(raw: unknown, now = Date.now()): NotebookSyncedState {
  const out = emptyNotebookState();
  if (!isPlainObject(raw)) return out;

  const dismissCutoff = now - DISMISSED_TTL_MS;
  if (isPlainObject(raw.dismissed)) {
    for (const [scope, bucket] of Object.entries(raw.dismissed)) {
      if (!isPlainObject(bucket)) continue;
      const clean: Record<string, DismissedEntry> = {};
      for (const [k, v] of Object.entries(bucket)) {
        if (!k) continue;
        if (typeof v === "number" && Number.isFinite(v) && v > dismissCutoff) {
          clean[k] = { d: true, at: v };
        } else if (isPlainObject(v) && typeof v.at === "number" && Number.isFinite(v.at) && v.at > dismissCutoff) {
          clean[k] = { d: Boolean(v.d), at: v.at };
        }
      }
      if (Object.keys(clean).length > 0) out.dismissed[scope] = clean;
    }
  }

  const clearedAt =
    typeof raw.convAgentsClearedAt === "number" && Number.isFinite(raw.convAgentsClearedAt) && raw.convAgentsClearedAt > 0
      ? raw.convAgentsClearedAt
      : 0;
  if (clearedAt > 0) out.convAgentsClearedAt = clearedAt;

  const convCutoff = Math.max(now - CONV_AGENTS_TTL_MS, clearedAt);
  if (isPlainObject(raw.convAgents)) {
    for (const [scope, bucket] of Object.entries(raw.convAgents)) {
      if (!scope || !isPlainObject(bucket)) continue;
      const pairs: [string, number][] = [];
      for (const [k, v] of Object.entries(bucket)) {
        if (k && typeof v === "number" && Number.isFinite(v) && v > convCutoff) {
          pairs.push([k, v]);
        }
      }
      if (pairs.length > 0) {
        pairs.sort((a, b) => b[1] - a[1]);
        out.convAgents[scope] = Object.fromEntries(pairs.slice(0, MAX_CONV_AGENTS_PER_SCOPE));
      }
    }
  }

  const pinTombCutoff = now - PIN_TOMBSTONE_TTL_MS;
  if (isPlainObject(raw.pins)) {
    for (const [sid, bucket] of Object.entries(raw.pins)) {
      if (!sid || !isPlainObject(bucket)) continue;
      const clean: Record<string, SyncedPinEntry> = {};
      for (const [id, v] of Object.entries(bucket)) {
        if (!id || !isPlainObject(v)) continue;
        const at = typeof v.at === "number" && Number.isFinite(v.at) ? v.at : 0;
        if (v.deleted) {
          if (at > pinTombCutoff) clean[id] = { deleted: true, at };
        } else {
          const pin = sanitizePin(v.pin);
          if (pin) {
            const effAt = at || Date.parse(pin.pinnedAt) || now;
            clean[id] = { pin, at: effAt };
          }
        }
      }
      if (Object.keys(clean).length > 0) out.pins[sid] = trimPinBucket(clean);
    }
  }

  return out;
}

function trimPinBucket(bucket: Record<string, SyncedPinEntry>): Record<string, SyncedPinEntry> {
  const live: [string, SyncedPinEntry][] = [];
  const tombs: [string, SyncedPinEntry][] = [];
  for (const [id, entry] of Object.entries(bucket)) {
    if (entry.deleted) tombs.push([id, entry]);
    else if (entry.pin) live.push([id, entry]);
  }
  live.sort((a, b) => (Date.parse(b[1].pin?.pinnedAt || "") || b[1].at) - (Date.parse(a[1].pin?.pinnedAt || "") || a[1].at));
  tombs.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries([...live.slice(0, MAX_PINS_PER_CONV), ...tombs.slice(0, MAX_PINS_PER_CONV)]);
}

/** Pure LWW-CRDT merge of two `NotebookSyncedState` snapshots. */
export function mergeNotebookState(
  a: NotebookSyncedState,
  b: NotebookSyncedState,
  now = Date.now(),
): NotebookSyncedState {
  const out = emptyNotebookState();
  const dismissCutoff = now - DISMISSED_TTL_MS;
  const dismissScopes = new Set([...Object.keys(a.dismissed), ...Object.keys(b.dismissed)]);
  for (const scope of dismissScopes) {
    const ba = a.dismissed[scope] ?? {};
    const bb = b.dismissed[scope] ?? {};
    const keys = new Set([...Object.keys(ba), ...Object.keys(bb)]);
    const merged: Record<string, DismissedEntry> = {};
    for (const k of keys) {
      const ea = ba[k];
      const eb = bb[k];
      let chosen: DismissedEntry | undefined;
      if (ea && eb) {
        if (eb.at > ea.at) chosen = eb;
        else if (ea.at > eb.at) chosen = ea;
        else chosen = ea.d ? ea : eb;
      } else {
        chosen = ea ?? eb;
      }
      if (chosen && chosen.at > dismissCutoff) merged[k] = { d: chosen.d, at: chosen.at };
    }
    if (Object.keys(merged).length > 0) out.dismissed[scope] = merged;
  }

  const clearedAt = Math.max(a.convAgentsClearedAt ?? 0, b.convAgentsClearedAt ?? 0);
  if (clearedAt > 0) out.convAgentsClearedAt = clearedAt;
  const convCutoff = Math.max(now - CONV_AGENTS_TTL_MS, clearedAt);
  const convScopes = new Set([...Object.keys(a.convAgents), ...Object.keys(b.convAgents)]);
  for (const scope of convScopes) {
    if (!scope) continue;
    const ba = a.convAgents[scope] ?? {};
    const bb = b.convAgents[scope] ?? {};
    const keys = new Set([...Object.keys(ba), ...Object.keys(bb)]);
    const pairs: [string, number][] = [];
    for (const k of keys) {
      const ts = Math.max(ba[k] ?? 0, bb[k] ?? 0);
      if (ts > convCutoff) pairs.push([k, ts]);
    }
    if (pairs.length > 0) {
      pairs.sort((x, y) => y[1] - x[1]);
      out.convAgents[scope] = Object.fromEntries(pairs.slice(0, MAX_CONV_AGENTS_PER_SCOPE));
    }
  }

  const pinTombCutoff = now - PIN_TOMBSTONE_TTL_MS;
  const pinSids = new Set([...Object.keys(a.pins), ...Object.keys(b.pins)]);
  for (const sid of pinSids) {
    if (!sid) continue;
    const ba = a.pins[sid] ?? {};
    const bb = b.pins[sid] ?? {};
    const keys = new Set([...Object.keys(ba), ...Object.keys(bb)]);
    const merged: Record<string, SyncedPinEntry> = {};
    for (const id of keys) {
      const ea = ba[id];
      const eb = bb[id];
      let chosen: SyncedPinEntry | undefined;
      if (ea && eb) {
        if (eb.at > ea.at) chosen = eb;
        else if (ea.at > eb.at) chosen = ea;
        else chosen = !ea.deleted ? ea : eb;
      } else {
        chosen = ea ?? eb;
      }
      if (!chosen) continue;
      if (chosen.deleted) {
        if (chosen.at > pinTombCutoff) merged[id] = { deleted: true, at: chosen.at };
      } else if (chosen.pin) {
        merged[id] = { pin: { ...chosen.pin }, at: chosen.at };
      }
    }
    if (Object.keys(merged).length > 0) out.pins[sid] = trimPinBucket(merged);
  }

  return out;
}

/** Stable serialization used for dirty/equality comparison and file persistence. */
export function serializeNotebookState(state: NotebookSyncedState): string {
  const sortObj = <T>(rec: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.keys(rec).sort().map((k) => [k, rec[k]]));
  const normalized: NotebookSyncedState = {
    version: 1,
    ...(state.convAgentsClearedAt ? { convAgentsClearedAt: state.convAgentsClearedAt } : {}),
    dismissed: Object.fromEntries(
      Object.keys(state.dismissed)
        .sort()
        .map((scope) => [scope, sortObj(state.dismissed[scope])]),
    ),
    convAgents: Object.fromEntries(
      Object.keys(state.convAgents)
        .sort()
        .map((scope) => [scope, sortObj(state.convAgents[scope])]),
    ),
    pins: Object.fromEntries(
      Object.keys(state.pins)
        .sort()
        .map((sid) => [sid, sortObj(state.pins[sid])]),
    ),
  };
  return JSON.stringify(normalized);
}

/** Reads legacy per-key localStorage entries and merges them into a unified state (one-way migration). */
function readLegacyLocalStorage(now = Date.now()): NotebookSyncedState {
  const out = emptyNotebookState();
  if (typeof localStorage === "undefined") return out;
  const dismissCutoff = now - DISMISSED_TTL_MS;
  const convCutoff = now - CONV_AGENTS_TTL_MS;
  try {
    const len = localStorage.length;
    for (let i = 0; i < len; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key === LEGACY_DISMISSED_KEY || key.startsWith(LEGACY_DISMISSED_PREFIX)) {
        const scope = key === LEGACY_DISMISSED_KEY ? "" : key.slice(LEGACY_DISMISSED_PREFIX.length);
        const parsed = JSON.parse(localStorage.getItem(key) || "null");
        if (!isPlainObject(parsed)) continue;
        const bucket = (out.dismissed[scope] ??= {});
        for (const [agentKey, ts] of Object.entries(parsed)) {
          if (typeof ts === "number" && Number.isFinite(ts) && ts > dismissCutoff) {
            const prev = bucket[agentKey];
            if (!prev || ts > prev.at) bucket[agentKey] = { d: true, at: ts };
          }
        }
      } else if (key.startsWith(LEGACY_CONV_AGENTS_PREFIX)) {
        const scope = key.slice(LEGACY_CONV_AGENTS_PREFIX.length);
        if (!scope) continue;
        const parsed = JSON.parse(localStorage.getItem(key) || "null");
        if (!isPlainObject(parsed)) continue;
        const bucket = (out.convAgents[scope] ??= {});
        for (const [agentId, ts] of Object.entries(parsed)) {
          if (typeof ts === "number" && Number.isFinite(ts) && ts > convCutoff) {
            bucket[agentId] = Math.max(bucket[agentId] ?? 0, ts);
          }
        }
      } else if (key.startsWith(LEGACY_PINS_PREFIX)) {
        const sid = key.slice(LEGACY_PINS_PREFIX.length);
        if (!sid) continue;
        const parsed = JSON.parse(localStorage.getItem(key) || "null");
        if (!Array.isArray(parsed)) continue;
        const bucket = (out.pins[sid] ??= {});
        for (const rawPin of parsed) {
          const pin = sanitizePin(rawPin);
          if (!pin) continue;
          const at = Date.parse(pin.pinnedAt) || now;
          const prev = bucket[pin.id];
          if (!prev || at > prev.at) bucket[pin.id] = { pin, at };
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return parseNotebookState(out, now);
}

function readLocalState(now = Date.now()): NotebookSyncedState {
  const legacy = readLegacyLocalStorage(now);
  if (typeof localStorage === "undefined") return legacy;
  try {
    const raw = localStorage.getItem(UNIFIED_STORAGE_KEY);
    if (!raw) return legacy;
    const unified = parseNotebookState(JSON.parse(raw), now);
    return mergeNotebookState(legacy, unified, now);
  } catch {
    return legacy;
  }
}

function writeLocalState(state: NotebookSyncedState): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(UNIFIED_STORAGE_KEY, serializeNotebookState(state));
  } catch {
    // ignore quota errors
  }
}

type ChangeListener = () => void;

let currentState: NotebookSyncedState | null = null;
let lastSerialized = "";
let syncTarget: { mid: string; tasksDir: string } | null = null;
let remoteMeta: { path: string; revision?: string; mtime?: string; size?: number; exists: boolean } | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pushInFlight: Promise<void> | null = null;
let pendingPush = false;
let storageListenerBound = false;

const listeners = new Set<ChangeListener>();

function notify(): void {
  listeners.forEach((fn) => fn());
}

function ensureLoaded(): NotebookSyncedState {
  if (!currentState) {
    currentState = readLocalState();
    lastSerialized = serializeNotebookState(currentState);
    if (!storageListenerBound && typeof window !== "undefined" && typeof window.addEventListener === "function") {
      storageListenerBound = true;
      window.addEventListener("storage", (e) => {
        if (e.key && e.key !== UNIFIED_STORAGE_KEY) return;
        const fromDisk = readLocalState();
        const merged = mergeNotebookState(currentState ?? emptyNotebookState(), fromDisk);
        const ser = serializeNotebookState(merged);
        if (ser !== lastSerialized) {
          currentState = merged;
          lastSerialized = ser;
          notify();
        }
      });
    }
  }
  return currentState;
}

export function subscribeNotebookSyncedState(listener: ChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNotebookSyncedState(): NotebookSyncedState {
  return ensureLoaded();
}

export function getActiveDismissedMap(scope: string): Map<string, number> {
  const state = ensureLoaded();
  const out = new Map<string, number>();
  const cutoff = Date.now() - DISMISSED_TTL_MS;
  const bucket = state.dismissed[scope];
  if (bucket) {
    for (const [k, entry] of Object.entries(bucket)) {
      if (entry.d && entry.at > cutoff) out.set(k, entry.at);
    }
  }
  return out;
}

export function getConvAgentsMap(scope: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!scope) return out;
  const state = ensureLoaded();
  const cutoff = Date.now() - CONV_AGENTS_TTL_MS;
  const bucket = state.convAgents[scope];
  if (bucket) {
    for (const [k, ts] of Object.entries(bucket)) {
      if (ts > cutoff) out.set(k, ts);
    }
  }
  return out;
}

export function getSyncedPins(sid: string): SyncedNotebookPin[] {
  if (!sid) return [];
  const state = ensureLoaded();
  const bucket = state.pins[sid];
  if (!bucket) return [];
  const live: SyncedNotebookPin[] = [];
  for (const entry of Object.values(bucket)) {
    if (!entry.deleted && entry.pin) live.push(entry.pin);
  }
  live.sort((a, b) => (Date.parse(b.pinnedAt) || 0) - (Date.parse(a.pinnedAt) || 0));
  return live.slice(0, MAX_PINS_PER_CONV);
}

function commitLocalMutation(next: NotebookSyncedState): boolean {
  const pruned = parseNotebookState(next);
  const ser = serializeNotebookState(pruned);
  if (ser === lastSerialized) return false;
  currentState = pruned;
  lastSerialized = ser;
  writeLocalState(pruned);
  notify();
  schedulePush();
  return true;
}

export function setSyncedDismissed(scope: string, agentKey: string, dismissed: boolean, at = Date.now()): boolean {
  const cur = ensureLoaded();
  const nextBucket = { ...(cur.dismissed[scope] ?? {}), [agentKey]: { d: dismissed, at } };
  return commitLocalMutation({
    ...cur,
    dismissed: { ...cur.dismissed, [scope]: nextBucket },
  });
}

export function clearSyncedDismissed(scope: string, at = Date.now()): boolean {
  const cur = ensureLoaded();
  const existing = cur.dismissed[scope];
  if (!existing) return false;
  let anyActive = false;
  const nextBucket: Record<string, DismissedEntry> = { ...existing };
  for (const [k, v] of Object.entries(existing)) {
    if (v.d) {
      anyActive = true;
      nextBucket[k] = { d: false, at };
    }
  }
  if (!anyActive) return false;
  return commitLocalMutation({
    ...cur,
    dismissed: { ...cur.dismissed, [scope]: nextBucket },
  });
}

export function recordSyncedConvAgents(scope: string, agentIds: readonly string[], now = Date.now()): boolean {
  if (!scope || !agentIds.length) return false;
  const cur = ensureLoaded();
  const existing = cur.convAgents[scope] ?? {};
  let changed = false;
  let materiallyChanged = false;
  const nextBucket: Record<string, number> = { ...existing };
  for (const id of agentIds) {
    if (!id) continue;
    const prev = nextBucket[id] ?? 0;
    if (!prev) {
      nextBucket[id] = now;
      changed = true;
      materiallyChanged = true;
    } else if (now - prev > 5 * 60_000) {
      nextBucket[id] = now;
      changed = true;
    }
  }
  if (!changed) return false;
  const next: NotebookSyncedState = {
    ...cur,
    convAgents: { ...cur.convAgents, [scope]: nextBucket },
  };
  const pruned = parseNotebookState(next, now);
  const ser = serializeNotebookState(pruned);
  if (ser === lastSerialized) return false;
  currentState = pruned;
  lastSerialized = ser;
  writeLocalState(pruned);
  if (materiallyChanged) notify();
  schedulePush();
  return materiallyChanged;
}

export function upsertSyncedPin(sid: string, pin: SyncedNotebookPin, at = Date.now()): boolean {
  if (!sid || !pin.id) return false;
  const cur = ensureLoaded();
  const nextBucket = trimPinBucket({ ...(cur.pins[sid] ?? {}), [pin.id]: { pin, at } });
  return commitLocalMutation({
    ...cur,
    pins: { ...cur.pins, [sid]: nextBucket },
  });
}

export function deleteSyncedPin(sid: string, id: string, at = Date.now()): boolean {
  if (!sid || !id) return false;
  const cur = ensureLoaded();
  const existing = cur.pins[sid]?.[id];
  if (!existing || existing.deleted) return false;
  const nextBucket = trimPinBucket({ ...(cur.pins[sid] ?? {}), [id]: { deleted: true, at } });
  return commitLocalMutation({
    ...cur,
    pins: { ...cur.pins, [sid]: nextBucket },
  });
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function stateFilePath(tasksDir: string): string {
  return joinPath(tasksDir, NOTEBOOK_STATE_FILENAME);
}

function schedulePush(delayMs = 500): void {
  pendingPush = true;
  if (!syncTarget) return;
  if (pushTimer !== null) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void flushNotebookSync();
  }, delayMs);
}

async function fetchRemoteState(mid: string, tasksDir: string): Promise<{ state: NotebookSyncedState; revision?: string; exists: boolean } | null> {
  const path = stateFilePath(tasksDir);
  try {
    const content = await api<FileContent>(`/machines/${enc(mid)}/file?path=${enc(path)}&cwd=${enc(tasksDir)}`);
    if (typeof content.text !== "string") return null;
    const parsed = parseNotebookState(JSON.parse(content.text));
    return { state: parsed, revision: content.revision, exists: true };
  } catch (err: unknown) {
    if (err instanceof ApiError && (err.status === 404 || err.code === "not_found")) {
      return { state: emptyNotebookState(), exists: false };
    }
    return null;
  }
}

/**
 * Pulls and merges `~/.persona/assistant/tasks/.notebook-state.json` from the assistant machine.
 * Pass `entryMeta` from the already-fetched `/fs` listing to avoid extra GETs when unchanged.
 */
export async function pullNotebookState(
  mid: string,
  tasksDir: string,
  opts: { entry?: { mtime?: string; size?: number } | null; force?: boolean } = {},
): Promise<void> {
  if (!mid || !tasksDir) return;
  const path = stateFilePath(tasksDir);
  const targetChanged = !syncTarget || syncTarget.mid !== mid || syncTarget.tasksDir !== tasksDir;
  syncTarget = { mid, tasksDir };
  if (targetChanged) {
    remoteMeta = null;
  }

  const local = ensureLoaded();
  const hasLocalData =
    Object.keys(local.dismissed).length > 0 ||
    Object.keys(local.convAgents).length > 0 ||
    Object.keys(local.pins).length > 0;

  // Fast path: directory listing explicitly told us the file does not exist on the server yet.
  if (opts.entry === null) {
    remoteMeta = { path, exists: false };
    if (hasLocalData || pendingPush) schedulePush(300);
    return;
  }

  // Fast path: file listing mtime+size matches what we already synced.
  if (
    !opts.force &&
    opts.entry &&
    remoteMeta?.exists &&
    remoteMeta.path === path &&
    remoteMeta.mtime &&
    remoteMeta.mtime === (opts.entry.mtime ?? "") &&
    remoteMeta.size === opts.entry.size
  ) {
    if (pendingPush) schedulePush(300);
    return;
  }

  const fetched = await fetchRemoteState(mid, tasksDir);
  if (!fetched) return;

  remoteMeta = {
    path,
    revision: fetched.revision,
    mtime: opts.entry?.mtime,
    size: opts.entry?.size,
    exists: fetched.exists,
  };

  const remoteSer = serializeNotebookState(fetched.state);
  const latestLocal = ensureLoaded();
  const merged = mergeNotebookState(latestLocal, fetched.state);
  const mergedSer = serializeNotebookState(merged);

  if (mergedSer !== lastSerialized) {
    currentState = merged;
    lastSerialized = mergedSer;
    writeLocalState(merged);
    notify();
  }

  // If merged state has information not yet persisted on the server (e.g. legacy localStorage migration
  // or concurrent local edits), push the merged snapshot back so other devices pick it up too.
  if ((!fetched.exists && hasLocalData) || (fetched.exists && mergedSer !== remoteSer) || pendingPush) {
    schedulePush(300);
  }
}

/** Flushes any pending local Notebook state changes to the assistant machine with conflict-safe merge retries. */
export async function flushNotebookSync(): Promise<void> {
  if (!syncTarget) return;
  if (pushInFlight) {
    pendingPush = true;
    return pushInFlight;
  }
  const target = syncTarget;
  const path = stateFilePath(target.tasksDir);

  const run = (async () => {
    const { writeTextFile } = await import("./file-ops");
    for (let attempt = 0; attempt < 3; attempt++) {
      pendingPush = false;
      const body = serializeNotebookState(ensureLoaded());
      const useCreate = !remoteMeta || remoteMeta.path !== path || !remoteMeta.exists;
      try {
        const written = await writeTextFile(
          target.mid,
          path,
          target.tasksDir,
          body,
          useCreate ? { create: true } : remoteMeta?.revision ? { revision: remoteMeta.revision } : { force: true },
        );
        remoteMeta = {
          path,
          revision: written.revision,
          mtime: written.mtime,
          size: written.size,
          exists: true,
        };
        if (!pendingPush) return;
      } catch (err: unknown) {
        if (
          err instanceof ApiError &&
          (err.status === 409 || err.code === "exists" || err.code === "file_changed" || err.status === 404 || err.code === "not_found")
        ) {
          const fetched = await fetchRemoteState(target.mid, target.tasksDir);
          if (!fetched) return;
          remoteMeta = { path, revision: fetched.revision, exists: fetched.exists };
          const merged = mergeNotebookState(ensureLoaded(), fetched.state);
          const mergedSer = serializeNotebookState(merged);
          if (mergedSer !== lastSerialized) {
            currentState = merged;
            lastSerialized = mergedSer;
            writeLocalState(merged);
            notify();
          }
          continue;
        }
        // Gracefully keep local state if machine is offline or tasks dir is read-only/missing.
        return;
      }
    }
  })();

  pushInFlight = run;
  try {
    await run;
  } finally {
    pushInFlight = null;
  }
}

/** Migrates synced conversation agent links and active pins from oldSid to newSid during conversation handover. */
export function migrateNotebookConversation(oldSid: string, newSid: string, now = Date.now()): boolean {
  if (!oldSid || !newSid || oldSid === newSid) return false;
  const st = ensureLoaded();
  let changed = false;
  let nextConvAgents = st.convAgents;
  let nextPins = st.pins;

  const oldAgents = st.convAgents[oldSid];
  if (oldAgents && Object.keys(oldAgents).length > 0) {
    const target = { ...(st.convAgents[newSid] ?? {}) };
    for (const [k, ts] of Object.entries(oldAgents)) {
      if ((target[k] ?? 0) < ts) {
        target[k] = ts;
        changed = true;
      }
    }
    nextConvAgents = { ...st.convAgents, [newSid]: target };
  }

  const oldPins = st.pins[oldSid];
  if (oldPins && Object.keys(oldPins).length > 0) {
    const target = { ...(st.pins[newSid] ?? {}) };
    for (const [id, entry] of Object.entries(oldPins)) {
      if (entry.deleted || !entry.pin) continue;
      if (!target[id] || target[id].deleted) {
        target[id] = { pin: { ...entry.pin }, at: now };
        changed = true;
      }
    }
    nextPins = { ...st.pins, [newSid]: trimPinBucket(target) };
  }

  if (!changed) return false;
  return commitLocalMutation({
    ...st,
    convAgents: nextConvAgents,
    pins: nextPins,
  });
}

/** Test helper: resets all in-memory sync state (does not clear localStorage). */
export function resetNotebookSyncForTests(): void {
  if (pushTimer !== null) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  currentState = null;
  lastSerialized = "";
  syncTarget = null;
  remoteMeta = null;
  pushInFlight = null;
  pendingPush = false;
}
