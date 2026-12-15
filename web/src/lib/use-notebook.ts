// Shared reactive store for the main-conversation Notebook ("小本本") and Single-Task Focus Drawer:
// - mtime-cached reading of `<assistantCwd>/tasks/*.md` via existing `/machines/{mid}/fs` & `/file`
// - upcoming enabled scheduled tasks via `/assistant/tasks`
// - shared reference to the main conversation's loaded transcript & jump-to-message callback
// - in-place checkbox toggle, task creation, and archiving
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api, ApiError, enc, sessionPath } from "./api";
import { joinPath, type FileContent, type FsListing } from "./files";
import {
  buildNotebookTasks,
  createTaskMarkdownTemplate,
  extractReferencedSessionIds,
  mergeFreshSessions,
  parseTaskMarkdown,
  slugifyTaskName,
  toggleTaskMarkdownPhase,
  type NotebookTask,
  type NotebookTimer,
  type ParsedTaskMarkdown,
} from "./assistant-notebook";
import {
  clearSyncedDismissed,
  flushNotebookSync,
  getActiveDismissedMap,
  getConvAgentsMap,
  NOTEBOOK_STATE_FILENAME,
  pullNotebookState,
  recordSyncedConvAgents,
  setSyncedDismissed,
  subscribeNotebookSyncedState,
} from "./notebook-sync";
import { dropTodo, putTodo, refreshAssistant, refreshRouterWatches, refreshTodos, useStore } from "./store";
import { updateTodo } from "./todos";
import type { Item, RouterWatch, Session } from "./types";

interface CachedMd {
  mtime: string;
  size: number;
  parsed: ParsedTaskMarkdown;
}

interface RemoteTaskRow {
  id?: string;
  title?: string;
  enabled?: boolean;
  next_run?: string;
  cron_text?: string;
}

export interface ArchivedTaskFile {
  name: string;
  path: string;
  title: string;
}

interface NotebookSnapshot {
  mdTasks: ParsedTaskMarkdown[];
  archivedFiles: ArchivedTaskFile[];
  timers: NotebookTimer[];
  loading: boolean;
  tasksDir: string;
  machineId: string;
  revision: number;
}

const listeners = new Set<() => void>();
const fileCache = new Map<string, CachedMd>();
const historyScannedScope = new Set<string>();
let syncedStateBound = false;

function ensureSyncedStateBound(): void {
  if (syncedStateBound) return;
  syncedStateBound = true;
  subscribeNotebookSyncedState(() => {
    setSnapshot({});
  });
}

function getDismissedAgents(scope = ""): Map<string, number> {
  ensureSyncedStateBound();
  return getActiveDismissedMap(scope);
}

function getConvAgents(scope: string): Map<string, number> {
  ensureSyncedStateBound();
  return getConvAgentsMap(scope);
}

/** Remembers agent session IDs dispatched or referenced in Persona conversation `scope` across reloads and devices. */
export function noteConversationAgents(scope: string, agentIds: readonly string[]): boolean {
  ensureSyncedStateBound();
  return recordSyncedConvAgents(scope, agentIds);
}

let snapshot: NotebookSnapshot = {
  mdTasks: [],
  archivedFiles: [],
  timers: [],
  loading: false,
  tasksDir: "",
  machineId: "",
  revision: 0,
};
let inFlight: Promise<void> | null = null;
let lastFetchAt = 0;
let lastScope = "";

// Active main-conversation transcript bridge so SidePanel's NotebookFocusPanel can filter
// relevant messages and jump back into ChatView without prop drilling.
interface TranscriptBridge {
  sid: string;
  mid: string;
  items: readonly Item[];
  jumpToItem: (itemId: string) => void;
  sendToMain: (text: string) => void;
}
let bridge: TranscriptBridge | null = null;
const bridgeListeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

function emitBridge() {
  bridgeListeners.forEach((l) => l());
}

export function registerMainNotebookBridge(next: TranscriptBridge | null): void {
  if (
    bridge?.sid === next?.sid &&
    bridge?.mid === next?.mid &&
    bridge?.items === next?.items &&
    bridge?.jumpToItem === next?.jumpToItem &&
    bridge?.sendToMain === next?.sendToMain
  ) {
    return;
  }
  bridge = next;
  emitBridge();
}

export function useMainNotebookBridge(): TranscriptBridge | null {
  return useSyncExternalStore(
    (l) => {
      bridgeListeners.add(l);
      return () => bridgeListeners.delete(l);
    },
    () => bridge,
    () => null,
  );
}

function setSnapshot(patch: Partial<NotebookSnapshot>) {
  snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 };
  emit();
}

function parseTimers(rows: RemoteTaskRow[]): NotebookTimer[] {
  const out: NotebookTimer[] = [];
  for (const r of rows) {
    if (!r.enabled || !r.id || !r.title) continue;
    const nextRun = r.next_run || "";
    if (!nextRun || nextRun.startsWith("0001-")) continue;
    const nextMs = Date.parse(nextRun);
    if (!Number.isFinite(nextMs) || nextMs <= 0) continue;
    out.push({
      id: r.id,
      title: r.title,
      nextRun,
      nextMs,
      cronText: r.cron_text || undefined,
      enabled: true,
    });
  }
  out.sort((a, b) => a.nextMs - b.nextMs);
  return out;
}

/** Fetches `tasks/*.md` (mtime-cached) and upcoming enabled timers for `(mid, assistantCwd)`. */
export async function refreshNotebook(mid: string, assistantCwd: string, force = false): Promise<void> {
  if (!mid || !assistantCwd) return;
  const tasksDir = joinPath(assistantCwd, "tasks");
  const scope = `${mid}:${tasksDir}`;
  if (!force && inFlight && scope === lastScope) return inFlight;
  if (!force && scope === lastScope && Date.now() - lastFetchAt < 4000) return;

  lastScope = scope;
  if (snapshot.machineId !== mid || snapshot.tasksDir !== tasksDir) {
    fileCache.clear();
    setSnapshot({ machineId: mid, tasksDir, loading: true, mdTasks: [] });
  } else if (!snapshot.loading && snapshot.revision === 0) {
    setSnapshot({ loading: true });
  }

  const run = (async () => {
    try {
      const archiveDir = joinPath(tasksDir, "archive");
      const [fsRes, archiveRes, timersRes] = await Promise.all([
        api<FsListing>(`/machines/${enc(mid)}/fs?path=${enc(tasksDir)}`).catch((err: unknown) => {
          // Missing `tasks/` folder is normal before the first task card is created.
          if (err instanceof ApiError && (err.status === 404 || err.code === "not_found")) {
            return { path: tasksDir, entries: [], truncated: false } as FsListing;
          }
          return null;
        }),
        api<FsListing>(`/machines/${enc(mid)}/fs?path=${enc(archiveDir)}`).catch(() => null),
        api<{ tasks?: RemoteTaskRow[] }>("/assistant/tasks").catch(() => null),
      ]);

      ensureSyncedStateBound();
      const stateEntry = fsRes
        ? (fsRes.entries ?? []).find((e) => !e.dir && e.name === NOTEBOOK_STATE_FILENAME) ?? null
        : undefined;
      const syncPromise = pullNotebookState(mid, tasksDir, {
        entry: stateEntry === undefined ? undefined : stateEntry ? { mtime: stateEntry.mtime, size: stateEntry.size } : null,
        force,
      }).catch(() => {});

      let nextMd = snapshot.mdTasks;
      if (fsRes) {
        const mdFiles = (fsRes.entries ?? []).filter((e) => !e.dir && e.name.toLowerCase().endsWith(".md") && !e.name.startsWith("."));
        const livePaths = new Set<string>();
        const parsedList: ParsedTaskMarkdown[] = [];
        await Promise.all([
          syncPromise,
          ...mdFiles.slice(0, 40).map(async (entry) => {
            const fullPath = joinPath(tasksDir, entry.name);
            livePaths.add(fullPath);
            const mtime = entry.mtime ?? "";
            const cached = fileCache.get(fullPath);
            if (!force && cached && cached.mtime === mtime && cached.size === entry.size) {
              parsedList.push(cached.parsed);
              return;
            }
            try {
              const content = await api<FileContent>(`/machines/${enc(mid)}/file?path=${enc(fullPath)}&cwd=${enc(tasksDir)}`);
              if (typeof content.text !== "string") return;
              const mtimeMs = mtime ? Date.parse(mtime) || 0 : Date.now();
              const parsed = parseTaskMarkdown(entry.name, fullPath, content.text, { mtimeMs, revision: content.revision });
              fileCache.set(fullPath, { mtime, size: entry.size, parsed });
              parsedList.push(parsed);
            } catch {
              if (cached) parsedList.push(cached.parsed);
            }
          }),
        ]);
        for (const k of [...fileCache.keys()]) {
          if (!livePaths.has(k)) fileCache.delete(k);
        }
        parsedList.sort((a, b) => b.mtimeMs - a.mtimeMs || a.title.localeCompare(b.title));
        nextMd = parsedList;
      } else {
        await syncPromise;
      }

      const nextArchived: ArchivedTaskFile[] = archiveRes
        ? (archiveRes.entries ?? [])
            .filter((e) => !e.dir && e.name.toLowerCase().endsWith(".md") && !e.name.startsWith("."))
            .sort((a, b) => Date.parse(b.mtime || "") - Date.parse(a.mtime || ""))
            .slice(0, 30)
            .map((e) => ({
              name: e.name,
              path: joinPath(archiveDir, e.name),
              title: e.name.replace(/\.md$/i, ""),
            }))
        : snapshot.archivedFiles;

      const nextTimers = timersRes?.tasks ? parseTimers(timersRes.tasks) : snapshot.timers;
      lastFetchAt = Date.now();
      setSnapshot({
        machineId: mid,
        tasksDir,
        mdTasks: nextMd,
        archivedFiles: nextArchived,
        timers: nextTimers,
        loading: false,
      });
    } finally {
      inFlight = null;
    }
  })();

  inFlight = run;
  return run;
}

/** Toggles one checkbox line inside a `tasks/*.md` card and persists it to the assistant machine. */
export async function toggleNotebookPhase(task: NotebookTask, lineIndex: number): Promise<void> {
  if (task.source !== "markdown" || !task.filePath || !task.rawMarkdown) return;
  const mid = snapshot.machineId;
  const tasksDir = snapshot.tasksDir;
  if (!mid || !tasksDir) return;

  const updatedRaw = toggleTaskMarkdownPhase(task.rawMarkdown, lineIndex);
  if (updatedRaw === task.rawMarkdown) return;

  // Optimistic update
  const updatedParsed = parseTaskMarkdown(task.fileName || "task.md", task.filePath, updatedRaw, {
    mtimeMs: Date.now(),
    revision: task.revision,
  });
  setSnapshot({
    mdTasks: snapshot.mdTasks.map((m) => (m.filePath === task.filePath ? updatedParsed : m)),
  });

  const { writeTextFile } = await import("./file-ops");
  const written = await writeTextFile(mid, task.filePath, tasksDir, updatedRaw, {
    revision: task.revision,
    force: true,
  });
  const finalParsed = parseTaskMarkdown(task.fileName || "task.md", task.filePath, updatedRaw, {
    mtimeMs: written.mtime ? Date.parse(written.mtime) || Date.now() : Date.now(),
    revision: written.revision,
  });
  fileCache.set(task.filePath, {
    mtime: written.mtime ?? new Date().toISOString(),
    size: written.size,
    parsed: finalParsed,
  });
  setSnapshot({
    mdTasks: snapshot.mdTasks.map((m) => (m.filePath === task.filePath ? finalParsed : m)),
  });
}

/** Creates a new `tasks/<slug>.md` card on the assistant machine and refreshes the notebook. */
export async function createNotebookTask(title: string, note = "", phases: string[] = [], conversation?: string): Promise<string> {
  const mid = snapshot.machineId;
  const tasksDir = snapshot.tasksDir;
  if (!mid || !tasksDir) throw new Error("助手目录尚未就绪");

  const fileName = slugifyTaskName(title);
  const fullPath = joinPath(tasksDir, fileName);
  const body = createTaskMarkdownTemplate(title, note, phases, conversation);
  const { writeTextFile } = await import("./file-ops");
  const written = await writeTextFile(mid, fullPath, tasksDir, body, { create: true });
  const parsed = parseTaskMarkdown(fileName, fullPath, body, {
    mtimeMs: written.mtime ? Date.parse(written.mtime) || Date.now() : Date.now(),
    revision: written.revision,
  });
  fileCache.set(fullPath, { mtime: written.mtime ?? "", size: written.size, parsed });
  setSnapshot({ mdTasks: [parsed, ...snapshot.mdTasks.filter((m) => m.filePath !== fullPath)] });
  return `md:${parsed.slug}`;
}

/** Restores an archived `tasks/archive/*.md` file back into `tasks/`. */
export async function restoreArchivedTaskFile(archivedPath: string): Promise<void> {
  const mid = snapshot.machineId;
  const tasksDir = snapshot.tasksDir;
  if (!mid || !tasksDir || !archivedPath) return;
  const archiveDir = joinPath(tasksDir, "archive");
  const { moveEntries } = await import("./file-ops");
  await moveEntries(mid, [archivedPath], archiveDir, tasksDir, "keep");
  const assistantCwd = tasksDir.replace(/\/tasks\/?$/, "");
  await refreshNotebook(mid, assistantCwd, true);
}

/** Marks a notebook task done/archived and returns an undo handler. */
export async function archiveNotebookTask(task: NotebookTask): Promise<(() => Promise<void>) | undefined> {
  if (task.source === "todo" && task.todo) {
    const todoId = task.todo.id;
    const updated = await updateTodo(todoId, { done: true });
    putTodo(updated);
    void refreshTodos();
    return async () => {
      const reopened = await updateTodo(todoId, { done: false });
      putTodo(reopened);
      void refreshTodos();
    };
  }
  if (task.source === "markdown" && task.filePath) {
    const mid = snapshot.machineId;
    const tasksDir = snapshot.tasksDir;
    if (!mid || !tasksDir) return undefined;
    const archiveDir = joinPath(tasksDir, "archive");
    const { makeFolder, moveEntries } = await import("./file-ops");
    try {
      await makeFolder(mid, tasksDir, tasksDir, "archive");
    } catch (err) {
      // Ignore if archive folder already exists
      if (!(err instanceof ApiError && err.code === "exists")) throw err;
    }
    const moved = await moveEntries(mid, [task.filePath], tasksDir, archiveDir, "keep");
    const archivedPath = moved[0]?.to || joinPath(archiveDir, task.fileName || task.filePath.split("/").pop() || "task.md");
    fileCache.delete(task.filePath);
    const archivedEntry: ArchivedTaskFile = {
      name: archivedPath.split("/").pop() || task.fileName || "task.md",
      path: archivedPath,
      title: task.title || archivedPath.split("/").pop()?.replace(/\.md$/i, "") || "task",
    };
    setSnapshot({
      mdTasks: snapshot.mdTasks.filter((m) => m.filePath !== task.filePath),
      archivedFiles: [archivedEntry, ...snapshot.archivedFiles.filter((f) => f.path !== archivedPath)],
    });
    return () => restoreArchivedTaskFile(archivedPath);
  }
  return undefined;
}

/** Deletes a Persona todo directly from the notebook if needed. */
export async function removeNotebookTodo(todoId: string): Promise<void> {
  await api(`/todos/${enc(todoId)}`, { method: "DELETE" });
  dropTodo(todoId);
}

/** Hides an unbound Agent row from the Notebook without touching or stopping the live Agent session. */
export function dismissNotebookAgent(machineId: string, sessionId: string, scope = ""): void {
  if (!machineId || !sessionId) return;
  ensureSyncedStateBound();
  setSyncedDismissed(scope, `${machineId}/${sessionId}`, true);
}

/** Restores a single previously hidden unbound Agent row back into the Notebook. */
export function undismissNotebookAgent(machineId: string, sessionId: string, scope = ""): void {
  if (!machineId || !sessionId) return;
  ensureSyncedStateBound();
  setSyncedDismissed(scope, `${machineId}/${sessionId}`, false);
}

/** Stops watching an independent Agent for conversation `scope` without touching the Agent itself. */
export async function unwatchNotebookAgent(machineId: string, sessionId: string, scope = ""): Promise<void> {
  if (!machineId || !sessionId) return;
  const q = scope ? `?conversation=${enc(scope)}` : "";
  await api(`/assistant/router/watches/${enc(machineId)}/${enc(sessionId)}${q}`, { method: "DELETE" });
  await refreshAssistant();
}

/** Restores all previously hidden unbound Agent rows back into the Notebook. */
export function restoreDismissedNotebookAgents(scope = ""): void {
  ensureSyncedStateBound();
  clearSyncedDismissed(scope);
}

/** Deletes or removes any NotebookTask and returns an optional undo handler. */
export async function deleteNotebookTask(task: NotebookTask, scope = ""): Promise<{ outcome: "deleted" | "dismissed"; undo?: () => Promise<void> | void }> {
  if (task.source === "todo" && task.todo) {
    await removeNotebookTodo(task.todo.id);
    return { outcome: "deleted" };
  }
  if (task.source === "markdown" && task.filePath) {
    const mid = snapshot.machineId;
    const tasksDir = snapshot.tasksDir;
    if (!mid || !tasksDir) throw new Error("助手目录尚未就绪");
    const { trashEntries, restoreEntries } = await import("./file-ops");
    const trashed = await trashEntries(mid, [task.filePath], tasksDir);
    fileCache.delete(task.filePath);
    setSnapshot({ mdTasks: snapshot.mdTasks.filter((m) => m.filePath !== task.filePath) });
    const trashId = trashed[0]?.trash_id;
    const assistantCwd = tasksDir.replace(/\/tasks\/?$/, "");
    return {
      outcome: "deleted",
      undo: trashId
        ? async () => {
            await restoreEntries(mid, [trashId]);
            await refreshNotebook(mid, assistantCwd, true);
          }
        : undefined,
    };
  }
  const lead = task.agents[0];
  if (lead?.machineId && lead.sessionId) {
    dismissNotebookAgent(lead.machineId, lead.sessionId, scope);
    return {
      outcome: "dismissed",
      undo: () => undismissNotebookAgent(lead.machineId, lead.sessionId, scope),
    };
  }
  return { outcome: "dismissed" };
}

/** Hook returning the live unified NotebookTask list, timers, and refresh handle. */
export function useNotebookData(opts: { mid?: string; assistantCwd?: string; mainSid?: string; items?: readonly Item[]; active?: boolean; refreshSignal?: unknown }) {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
    () => snapshot,
  );
  const todos = useStore((s) => s.todos);
  const sessionsMap = useStore((s) => s.sessions);
  const sessionSummaries = useStore((s) => s.sessionSummaries);
  const taskRows = useStore((s) => s.taskRows);
  const features = useStore((s) => s.features);
  const interactions = useStore((s) => s.interactions);
  const machines = useStore((s) => s.machines);
  const assistant = useStore((s) => s.assistant);

  const mid = opts.mid || assistant?.machine_id || assistant?.main_machine_id || "";
  const cwd = opts.assistantCwd || assistant?.cwd || "";
  const mainSid = opts.mainSid || assistant?.main || "";
  const active = opts.active ?? true;
  const routerMode = Boolean(assistant?.router_mode);

  useEffect(() => {
    if (!active || !mid || !cwd) return;
    void refreshNotebook(mid, cwd, false);
    if (routerMode) void refreshRouterWatches();
    const onFocus = () => {
      void refreshNotebook(mid, cwd, false);
      if (routerMode) void refreshRouterWatches();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") void flushNotebookSync();
      else {
        void refreshNotebook(mid, cwd, false);
        if (routerMode) void refreshRouterWatches();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const id = window.setInterval(() => {
      void refreshNotebook(mid, cwd, false);
      if (routerMode) void refreshRouterWatches();
    }, 30_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(id);
    };
  }, [active, mid, cwd, routerMode]);

  // Refresh when the chat's turn count or state ticks (picks up newly dispatched/watched Agents immediately).
  useEffect(() => {
    if (!active || !mid || !cwd || opts.refreshSignal === undefined) return;
    void refreshNotebook(mid, cwd, false);
    if (routerMode) void refreshRouterWatches();
  }, [active, mid, cwd, routerMode, opts.refreshSignal]);

  const allSessions = useMemo<Session[]>(() => {
    const detailed = Object.values(sessionsMap).flat();
    const tracked = Object.values(taskRows);
    if (!features.includes("sessions_list")) return tracked.length ? mergeFreshSessions(detailed, tracked) : detailed;
    return mergeFreshSessions(detailed, sessionSummaries, tracked);
  }, [sessionsMap, sessionSummaries, taskRows, features]);

  const scope = opts.mainSid || "";

  // Record agent IDs seen in currently-loaded transcript items so they survive page refreshes and pagination.
  useEffect(() => {
    if (!active || !scope || !opts.items?.length || !allSessions.length) return;
    const found = extractReferencedSessionIds(opts.items, allSessions);
    if (found.length > 0) noteConversationAgents(scope, found);
  }, [active, scope, opts.items, allSessions]);

  // One-time deeper backfill (last 150 items) per conversation so agents dispatched 15–60 minutes ago
  // (just outside the initial loaded page) are immediately discovered for the "本对话" view.
  useEffect(() => {
    if (!active || !mid || !scope || !allSessions.length) return;
    const scanKey = `${mid}/${scope}`;
    if (historyScannedScope.has(scanKey)) return;
    historyScannedScope.add(scanKey);
    let cancelled = false;
    void api<{ items?: Item[] }>(`${sessionPath(mid, scope)}/items?limit=150`)
      .then((res) => {
        if (cancelled || !res?.items?.length) return;
        const found = extractReferencedSessionIds(res.items, allSessions);
        if (found.length > 0) noteConversationAgents(scope, found);
      })
      .catch(() => {
        historyScannedScope.delete(scanKey);
      });
    return () => {
      cancelled = true;
    };
  }, [active, mid, scope, allSessions.length]);

  const dismissed = useMemo(() => getDismissedAgents(scope), [scope, snap.revision]);
  const convWatches = useMemo<RouterWatch[]>(() => {
    const list = assistant?.router_watches;
    if (!list?.length || !scope) return [];
    return list.filter((w) => w.conversation_id === scope && Boolean(w.session_id));
  }, [assistant?.router_watches, scope]);

  const watchedMap = useMemo(() => {
    const out = new Map<string, RouterWatch>();
    for (const w of convWatches) {
      if (w.machine_id && w.session_id) out.set(`${w.machine_id}/${w.session_id}`, w);
      if (w.session_id) out.set(w.session_id, w);
    }
    return out;
  }, [convWatches]);

  const convAgentIds = useMemo(() => {
    const ids = new Set<string>(getConvAgents(scope).keys());
    for (const w of convWatches) {
      if (w.session_id) ids.add(w.session_id);
    }
    return ids;
  }, [scope, snap.revision, convWatches]);

  const tasks = useMemo(
    () =>
      buildNotebookTasks({
        markdownTasks: snap.mdTasks,
        todos,
        sessions: allSessions,
        interactions,
        machines,
        mainSid,
        conversationAgentIds: convAgentIds,
        watchedAgents: convWatches,
        dismissedAgents: dismissed,
      }),
    [snap.mdTasks, snap.revision, todos, allSessions, interactions, machines, mainSid, convAgentIds, convWatches, dismissed],
  );

  // Only count dismissed agents that would still be visible right now if not dismissed
  // (so aged-out idle sessions > 6h/24h never leave a stale "恢复已移除会话" footer button).
  const activeDismissedCount = useMemo(() => {
    if (dismissed.size === 0) return 0;
    const withoutDismiss = buildNotebookTasks({
      markdownTasks: snap.mdTasks,
      todos,
      sessions: allSessions,
      interactions,
      machines,
      mainSid,
      conversationAgentIds: convAgentIds,
      watchedAgents: convWatches,
    });
    const shownIds = new Set(tasks.map((t) => t.id));
    return withoutDismiss.filter((t) => t.source === "agent" && !shownIds.has(t.id)).length;
  }, [dismissed.size, snap.mdTasks, todos, allSessions, interactions, machines, mainSid, convAgentIds, convWatches, tasks]);

  return {
    tasks,
    archivedFiles: snap.archivedFiles,
    timers: snap.timers,
    loading: snap.loading,
    tasksDir: snap.tasksDir || (cwd ? joinPath(cwd, "tasks") : ""),
    machineId: mid,
    convAgentIds,
    watchedMap,
    dismissedCount: activeDismissedCount,
    refresh: () => {
      void refreshNotebook(mid, cwd, true);
      if (routerMode) void refreshRouterWatches();
    },
  };
}
