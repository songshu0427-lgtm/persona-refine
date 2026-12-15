// Pure logic for the Collie-inspired main-conversation Notebook ("小本本"):
// parses assistant `tasks/*.md` task cards, merges them with live open todos and
// active/recent unbound Agents, extracts today's local file artifacts, and filters
// task-relevant turns for the Single-Task Focus Drawer.
import { sessionTitle, stateOf } from "./format";
import { plainMarkdown } from "./plain-markdown";
import type { Todo } from "./todos";
import type { AgentState, Interaction, Item, Machine, RouterWatch, Session } from "./types";

export type NotebookPhaseStatus = "done" | "doing" | "todo";

export interface NotebookPhase {
  /** Zero-based line index in the source markdown file, for in-place checkbox toggles. */
  lineIndex: number;
  text: string;
  status: NotebookPhaseStatus;
}

export interface ParsedTaskMarkdown {
  slug: string;
  fileName: string;
  filePath: string;
  title: string;
  note: string;
  phases: NotebookPhase[];
  progressDone: number;
  progressInProgress: number;
  progressTotal: number;
  /** Bound `<machine_id>/<session_id>` or bare `<session_id>` refs found in the card. */
  agentRefs: { machineId?: string; sessionId: string }[];
  /** Optional Persona conversation ID (`对话` / `conversation`) that owns this task card. */
  conversation?: string;
  toneHint?: "attn" | "done";
  completed: boolean;
  raw: string;
  revision?: string;
  mtimeMs: number;
}

export interface NotebookAgentRef {
  machineId: string;
  sessionId: string;
  title: string;
  machineName: string;
  state: AgentState;
  session?: Session;
  activity?: string;
  hasAsk: boolean;
}

export type NotebookTone = "attn" | "active" | "idle" | "done";
export type NotebookTaskSource = "markdown" | "todo" | "agent";

export interface NotebookTask {
  id: string;
  source: NotebookTaskSource;
  title: string;
  note: string;
  tone: NotebookTone;
  phases: NotebookPhase[];
  progressDone: number;
  progressInProgress: number;
  progressTotal: number;
  agents: NotebookAgentRef[];
  filePath?: string;
  fileName?: string;
  rawMarkdown?: string;
  revision?: string;
  /** Optional Persona conversation ID that owns this task card or todo. */
  conversation?: string;
  todo?: Todo;
  updatedAt: number;
  completed: boolean;
}

export interface NotebookArtifact {
  path: string;
  name: string;
  ext: string;
  itemId?: string;
  at?: string;
}

export interface NotebookTimer {
  id: string;
  title: string;
  nextRun: string;
  nextMs: number;
  cronText?: string;
  enabled: boolean;
}

export interface NotebookMatchedMessage {
  id: string;
  itemId?: string;
  isUser: boolean;
  text: string;
  ts?: string;
}

const CHECK_LINE_RE = /^(\s*[-*+]\s*`?\[)([ xX~/])(\]`?\s*)(.*)$/;
const BULLET_PREFIX_RE = /^\s*(?:[-*+•>]\s*|\d+[.)]\s+)/;
const FIELD_LINE_RE = /^\s*(?:\*{1,2}|_{1,2})?([A-Za-z][A-Za-z0-9 _/-]{0,24}|[\u4e00-\u9fff]{1,8})(?:\*{1,2}|_{1,2})?\s*[:：]\s*(.*)$/;
const INLINE_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g;
const MACHINE_SESSION_RE = /\b([a-z0-9][a-z0-9._-]{1,31})\/((?:agy-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,36})\b/gi;
const BARE_SESSION_RE = /\b((?:agy-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

const ARTIFACT_PATH_RE = /(?:^|[\s（(【\[「『"'`,:;：；、])((?:~\/|\/[A-Za-z0-9._-]+\/)[A-Za-z0-9._/@+\-\u4e00-\u9fff]+\.(?:html?|csv|tsv|md|markdown|mdx|pdf|json|ya?ml|txt|svg|png|jpe?g|webp|xlsx|docx|py|go|tsx?|jsx?|sql|sh|log))(?::\d+(?:-\d+)?)?/g;

const ATTN_KEYWORDS = ["等待", "待确认", "需确认", "拍板", "阻塞", "卡住", "卡点", "失败", "异常", "报错", "blocked", "waiting", "failed", "error"];
const DONE_PREFIXES = ["已完成", "完成", "已结束", "已关闭", "done", "completed", "closed", "finished"];

function stripInlineMarkdown(s: string): string {
  return s
    .replace(INLINE_LINK_RE, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{23E9}-\u{23FA}\uFE0F\u200D\s]+/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fieldRank(key: string): number {
  const k = key.trim().toLowerCase();
  if (["status", "stage", "phase", "current", "状态", "阶段", "当前", "当前阶段", "当前状态", "现状", "进展", "当前进展", "进行中", "进度"].includes(k)) return 1;
  if (["next", "next step", "next steps", "下一步", "下步", "后续", "待办", "待处理", "blocked", "阻塞", "卡点"].includes(k)) return 2;
  if (["goal", "objective", "purpose", "目标", "目的", "摘要", "summary", "说明", "背景"].includes(k)) return 3;
  if (["done", "已完成", "完成"].includes(k)) return 4;
  return 0;
}

function isMetaKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return ["agent", "agents", "worker", "workers", "session", "sessions", "machine", "repo", "branch", "path", "id", "created", "updated", "owner", "topic", "thread", "话题", "线程", "机器", "仓库", "分支", "路径", "会话"].includes(k);
}

function isAgentKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return ["agent", "agents", "worker", "workers", "session", "sessions", "会话"].includes(k);
}

function isConversationKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return ["conversation", "conv", "对话", "所属对话"].includes(k);
}

function hasAttnSignal(s: string): boolean {
  const low = s.toLowerCase();
  return ATTN_KEYWORDS.some((kw) => low.includes(kw));
}

function isDoneStatusText(s: string): boolean {
  const low = s.trim().toLowerCase();
  return DONE_PREFIXES.some((p) => low === p || low.startsWith(p + " ") || low.startsWith(p + "，") || low.startsWith(p + "。") || low.startsWith(p + ":") || low.startsWith(p + "："));
}

/** Parses one `tasks/<slug>.md` markdown file into structured task progress, note and bound agent references. */
export function parseTaskMarkdown(
  fileName: string,
  filePath: string,
  raw: string,
  opts: { mtimeMs?: number; revision?: string } = {},
): ParsedTaskMarkdown {
  const slug = fileName.replace(/\.md$/i, "");
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let inFence = false;
  let title = "";
  let bestRank = 99;
  let bestNote = "";
  let statusValue = "";
  let fallbackDoing = "";
  let fallbackTodo = "";
  let fallbackAny = "";
  let sectionRank = 0;
  let conversation: string | undefined;

  const phases: NotebookPhase[] = [];
  let progressDone = 0;
  let progressInProgress = 0;
  let progressTotal = 0;

  const refSeen = new Set<string>();
  const agentRefs: { machineId?: string; sessionId: string }[] = [];

  const addRef = (machineId: string | undefined, sessionId: string) => {
    const sid = sessionId.trim();
    const mid = machineId?.trim() || undefined;
    if (!sid) return;
    const key = `${mid ?? ""}/${sid}`;
    if (refSeen.has(key)) return;
    // If an explicit mid/sid arrives after a bare sid, replace the bare entry.
    if (mid && refSeen.has(`/${sid}`)) {
      const idx = agentRefs.findIndex((r) => !r.machineId && r.sessionId === sid);
      if (idx >= 0) agentRefs.splice(idx, 1);
      refSeen.delete(`/${sid}`);
    }
    if (!mid && [...refSeen].some((k) => k.endsWith(`/${sid}`))) return;
    refSeen.add(key);
    agentRefs.push({ machineId: mid, sessionId: sid });
  };

  const extractRefsFromLine = (line: string, allowBare: boolean) => {
    const cleaned = line.replace(/https?:\/\/\S+/g, " ");
    MACHINE_SESSION_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MACHINE_SESSION_RE.exec(cleaned)) !== null) {
      addRef(m[1], m[2]);
    }
    if (allowBare) {
      BARE_SESSION_RE.lastIndex = 0;
      while ((m = BARE_SESSION_RE.exec(cleaned)) !== null) {
        addRef(undefined, m[1]);
      }
    }
  };

  const considerNote = (rank: number, val: string) => {
    const clean = stripInlineMarkdown(val);
    if (!clean) return;
    if (rank < bestRank) {
      bestRank = rank;
      bestNote = clean;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || /^-{3,}$/.test(trimmed)) continue;

    if (trimmed.startsWith("#")) {
      const heading = stripInlineMarkdown(trimmed.replace(/^#+\s*/, ""));
      if (!title && heading) {
        title = heading.slice(0, 80);
        sectionRank = 0;
      } else if (heading) {
        sectionRank = fieldRank(heading);
      }
      continue;
    }

    const cm = CHECK_LINE_RE.exec(line);
    if (cm) {
      const mark = cm[2].toLowerCase();
      const text = stripInlineMarkdown(cm[4]);
      progressTotal++;
      let status: NotebookPhaseStatus = "todo";
      if (mark === "x") {
        status = "done";
        progressDone++;
      } else if (mark === "~" || mark === "/") {
        status = "doing";
        progressInProgress++;
        if (text && !fallbackDoing) fallbackDoing = text;
        if (text && sectionRank > 0) {
          considerNote(sectionRank, text);
          sectionRank = 0;
        }
      } else {
        if (text && !fallbackTodo) fallbackTodo = text;
        if (text && sectionRank > 0) {
          considerNote(sectionRank, text);
          sectionRank = 0;
        }
      }
      if (text) {
        phases.push({ lineIndex: i, text: text.slice(0, 96), status });
        if (!fallbackAny) fallbackAny = text;
      }
      extractRefsFromLine(line, false);
      continue;
    }

    const unbulleted = trimmed.replace(BULLET_PREFIX_RE, "");
    const fm = FIELD_LINE_RE.exec(unbulleted);
    if (fm) {
      const key = fm[1];
      const val = fm[2].trim();
      if (isConversationKey(key)) {
        const cleanConv = stripInlineMarkdown(val);
        if (cleanConv && !conversation) conversation = cleanConv;
        continue;
      }
      if (isAgentKey(key)) {
        extractRefsFromLine(val, true);
        continue;
      }
      if (isMetaKey(key)) {
        extractRefsFromLine(val, false);
        continue;
      }
      const rank = fieldRank(key);
      if (rank > 0) {
        if (rank === 1 && !statusValue) statusValue = stripInlineMarkdown(val);
        considerNote(rank, val);
        extractRefsFromLine(val, false);
        continue;
      }
    }

    extractRefsFromLine(trimmed, false);
    const plain = stripInlineMarkdown(unbulleted);
    if (plain) {
      if (sectionRank > 0) {
        considerNote(sectionRank, plain);
        sectionRank = 0;
      } else if (!fallbackAny) {
        fallbackAny = plain;
      }
    }
  }

  const note = (bestNote || fallbackDoing || fallbackTodo || fallbackAny).slice(0, 120);
  const allChecked = progressTotal > 0 && progressDone === progressTotal;
  const completed = allChecked || (Boolean(statusValue) && isDoneStatusText(statusValue));
  const toneHint: "attn" | "done" | undefined = completed
    ? "done"
    : hasAttnSignal(statusValue || bestNote)
      ? "attn"
      : undefined;

  return {
    slug,
    fileName,
    filePath,
    title: title || slug,
    note,
    phases,
    progressDone,
    progressInProgress,
    progressTotal,
    agentRefs,
    conversation,
    toneHint,
    completed,
    raw,
    revision: opts.revision,
    mtimeMs: opts.mtimeMs ?? 0,
  };
}

/** Toggles a checkbox at `lineIndex` in a `tasks/*.md` file (`[x]` -> `[ ]`, `[ ]`/`[~]`/`[/]` -> `[x]`). */
export function toggleTaskMarkdownPhase(raw: string, lineIndex: number): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r\n|\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return raw;
  const m = CHECK_LINE_RE.exec(lines[lineIndex]);
  if (!m) return raw;
  const nextMark = m[2].toLowerCase() === "x" ? " " : "x";
  lines[lineIndex] = `${m[1]}${nextMark}${m[3]}${m[4]}`;
  return lines.join(eol);
}

/** Generates a safe `.md` filename for a new task card. */
export function slugifyTaskName(title: string, now = Date.now()): string {
  const ascii = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  if (ascii.length >= 2) return `${ascii}.md`;
  const d = new Date(now);
  const stamp = `${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  return `task-${stamp}.md`;
}

/** Builds a clean default markdown body for a newly created task card. */
export function createTaskMarkdownTemplate(title: string, note = "", phases: string[] = [], conversation?: string): string {
  const cleanTitle = title.trim() || "未命名任务";
  const lines = [`# ${cleanTitle}`, "", `- **状态**: ${note.trim() || "进行中"}`];
  if (conversation?.trim()) {
    lines.push(`- **对话**: \`${conversation.trim()}\``);
  }
  if (phases.length > 0) {
    lines.push("");
    for (const step of phases) {
      const s = step.trim();
      if (s) lines.push(`- [ ] ${s}`);
    }
  } else {
    lines.push("", "- [~] 启动与方案确认", "- [ ] 执行与验证");
  }
  lines.push("");
  return lines.join("\n");
}

export interface BuildNotebookInput {
  markdownTasks: ParsedTaskMarkdown[];
  todos: Todo[];
  sessions: Session[];
  interactions: Interaction[];
  machines: Machine[];
  mainSid?: string;
  /** Session IDs known to belong to the current Persona conversation (exempt from global idle cap, 24h window). */
  conversationAgentIds?: ReadonlySet<string>;
  /** Active backend Router watches owned by the current Persona conversation (guaranteed visible and ranked first). */
  watchedAgents?: readonly RouterWatch[];
  /** Dismissed unbound agents (`mid/sid` -> dismissedAt ms), hidden from Notebook unless newly asking. */
  dismissedAgents?: ReadonlyMap<string, number>;
  now?: number;
}

const SUMMARY_OVERLAY_FLAGS = [
  "quiet",
  "awaits_reply",
  "starting",
  "awaiting_first_message",
  "start_error",
  "start_error_code",
  "turn_error",
  "turn_error_kind",
  "turn_error_code",
  "turn_error_resets_at",
  "turn_error_resumes",
] as const;

function overlayLiveSession(existing: Session, live: Session): Session {
  const liveRev = live.rev ?? 0;
  const curRev = existing.rev ?? 0;
  const liveMs = sessionUpdatedMs(live);
  const curMs = sessionUpdatedMs(existing);
  const liveChanged =
    live.state !== existing.state ||
    live.status !== existing.status ||
    live.last_text !== existing.last_text ||
    live.activity !== existing.activity ||
    live.title !== existing.title ||
    (live.pending_interactions ?? 0) !== (existing.pending_interactions ?? 0);
  const liveIsFresher =
    liveRev > curRev ||
    (liveRev === curRev && (liveMs >= curMs || liveChanged)) ||
    (liveRev === 0 && curRev > 0 && (liveMs > curMs || live.state !== existing.state || live.status !== existing.status));
  if (!liveIsFresher) return existing;
  if (typeof live.waiting !== "boolean") return live;
  const merged: Session = {
    ...existing,
    ...live,
    background_working: live.background_working,
    background_waiting: live.background_waiting,
  };
  for (const key of SUMMARY_OVERLAY_FLAGS) {
    if (!(key in live)) delete merged[key];
  }
  return merged;
}

/** Merges cached open-chat details (`sessionsMap`) with live WebSocket summary rows (`sessionSummaries` / `taskRows`),
 *  always keeping the freshest state/status/activity/last_text so previously opened chats never freeze stale in Notebook. */
export function mergeFreshSessions(
  detailed: readonly Session[],
  liveSummaries: readonly Session[],
  taskRows: readonly Session[] = [],
): Session[] {
  const byKey = new Map<string, Session>();
  for (const s of detailed) {
    if (!s?.session_id) continue;
    byKey.set(`${s.machine_id}/${s.session_id}`, s);
  }
  for (const live of [...liveSummaries, ...taskRows]) {
    if (!live?.session_id) continue;
    const key = `${live.machine_id}/${live.session_id}`;
    const existing = byKey.get(key);
    byKey.set(key, existing ? overlayLiveSession(existing, live) : live);
  }
  return [...byKey.values()];
}

const RECENT_IDLE_WINDOW_MS = 6 * 60 * 60 * 1000;
const CONV_IDLE_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_DONE_MD_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_IDLE_AGENTS = 6;

const TONE_RANK: Record<NotebookTone, number> = {
  attn: 0,
  active: 1,
  idle: 2,
  done: 3,
};

function shortMachineLabel(machines: Machine[], mid: string): string {
  const name = machines.find((m) => m.id === mid)?.name ?? mid;
  const first = name.split("·")[0]?.trim() || name;
  return first.slice(0, 14);
}

function parseIsoMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sessionUpdatedMs(s: Session): number {
  return parseIsoMs(s.activity_at) || parseIsoMs(s.updated_at) || parseIsoMs(s.started_at);
}

function isVisibleWorkerSession(s: Session, mainSid?: string): boolean {
  if (!s.session_id || s.session_id === mainSid) return false;
  if (s.assistant || s.archived || s.folded_under || s.is_subagent) return false;
  return true;
}

/** Aggregates `tasks/*.md`, open Persona todos, and live/recent unbound Agents into one de-duplicated priority list. */
export function buildNotebookTasks(input: BuildNotebookInput): NotebookTask[] {
  const now = input.now ?? Date.now();
  const byKey = new Map<string, Session>();
  const bySid = new Map<string, Session>();
  for (const s of input.sessions) {
    byKey.set(`${s.machine_id}/${s.session_id}`, s);
    if (!bySid.has(s.session_id)) bySid.set(s.session_id, s);
  }
  const askSessions = new Set<string>();
  for (const ix of input.interactions) {
    askSessions.add(`${ix.machine_id}/${ix.session_id}`);
    if (ix.folded_under) askSessions.add(`${ix.machine_id}/${ix.folded_under}`);
  }

  const makeAgentRef = (machineId: string | undefined, sessionId: string, fallbackTitle?: string): NotebookAgentRef => {
    const session = (machineId ? byKey.get(`${machineId}/${sessionId}`) : undefined) ?? bySid.get(sessionId);
    const mid = session?.machine_id ?? machineId ?? "";
    const key = `${mid}/${sessionId}`;
    const hasAsk = askSessions.has(key);
    const st: AgentState = hasAsk ? "needs_you" : session ? stateOf(session) : "offline";
    const act = session?.activity?.trim() || (session?.last_text ? plainMarkdown(session.last_text).slice(0, 100) : undefined);
    return {
      machineId: mid,
      sessionId,
      title: session ? sessionTitle(session) : (fallbackTitle || sessionId.slice(0, 12)),
      machineName: mid ? shortMachineLabel(input.machines, mid) : "",
      state: st,
      session,
      activity: act,
      hasAsk,
    };
  };

  const watchedByKey = new Map<string, RouterWatch>();
  for (const w of input.watchedAgents ?? []) {
    if (!w?.session_id) continue;
    if (w.machine_id) watchedByKey.set(`${w.machine_id}/${w.session_id}`, w);
    watchedByKey.set(w.session_id, w);
  }
  const watchOfAgent = (mid: string, sid: string): RouterWatch | undefined =>
    (mid ? watchedByKey.get(`${mid}/${sid}`) : undefined) ?? watchedByKey.get(sid);
  const isTaskWatched = (task: NotebookTask): boolean =>
    task.agents.some((a) => Boolean(watchOfAgent(a.machineId, a.sessionId)));

  const claimed = new Set<string>();
  const claimedSids = new Set<string>();
  const out: NotebookTask[] = [];

  // 1. Markdown task cards (`tasks/*.md`)
  for (const md of input.markdownTasks) {
    if (md.completed && md.mtimeMs > 0 && now - md.mtimeMs > RECENT_DONE_MD_MS) continue;
    const agents = md.agentRefs.map((ref) => makeAgentRef(ref.machineId, ref.sessionId));
    for (const a of agents) {
      if (a.machineId) claimed.add(`${a.machineId}/${a.sessionId}`);
      if (a.sessionId) claimedSids.add(a.sessionId);
    }
    const anyAttn = agents.some((a) => a.hasAsk || a.state === "needs_you");
    const anyWorking = agents.some((a) => a.state === "working");
    let tone: NotebookTone = "idle";
    if (md.completed && !anyWorking && !anyAttn) tone = "done";
    else if (anyAttn || md.toneHint === "attn") tone = "attn";
    else if (anyWorking || md.progressInProgress > 0) tone = "active";

    const liveActivity = agents.find((a) => a.state === "needs_you" || a.state === "working")?.activity;
    const updatedAt = Math.max(md.mtimeMs, ...agents.map((a) => (a.session ? sessionUpdatedMs(a.session) : 0)));
    out.push({
      id: `md:${md.slug}`,
      source: "markdown",
      title: md.title,
      note: md.note || liveActivity || "",
      tone,
      phases: md.phases,
      progressDone: md.progressDone,
      progressInProgress: md.progressInProgress,
      progressTotal: md.progressTotal,
      agents,
      filePath: md.filePath,
      fileName: md.fileName,
      rawMarkdown: md.raw,
      revision: md.revision,
      conversation: md.conversation,
      updatedAt,
      completed: md.completed,
    });
  }

  // 2. Open Persona todos
  for (const todo of input.todos) {
    if (todo.done_at) continue;
    const activeLinks = (todo.agents ?? []).filter((a) => !a.released_at);
    const agents = activeLinks.map((a) => makeAgentRef(a.machine_id, a.session_id, a.title || a.agent));
    for (const a of agents) {
      if (a.machineId) claimed.add(`${a.machineId}/${a.sessionId}`);
      if (a.sessionId) claimedSids.add(a.sessionId);
    }
    const anyAttn = agents.some((a) => a.hasAsk || a.state === "needs_you") || Boolean(todo.ask && !todo.ask.outcome) || todo.supervision?.state === "needs_user";
    const anyWorking = agents.some((a) => a.state === "working");
    const tone: NotebookTone = anyAttn ? "attn" : anyWorking ? "active" : "idle";
    const note =
      agents.find((a) => a.state === "needs_you" || a.state === "working")?.activity ||
      (todo.notes ? plainMarkdown(todo.notes).split("\n")[0].slice(0, 120) : "") ||
      todo.start_error ||
      "";
    const updatedAt = Math.max(
      parseIsoMs(todo.updated_at),
      parseIsoMs(todo.created_at),
      ...agents.map((a) => (a.session ? sessionUpdatedMs(a.session) : 0)),
    );
    out.push({
      id: `todo:${todo.id}`,
      source: "todo",
      title: todo.title,
      note,
      tone,
      phases: [],
      progressDone: 0,
      progressInProgress: 0,
      progressTotal: 0,
      agents,
      conversation: todo.origin || todo.supervision?.supervisor || undefined,
      todo,
      updatedAt,
      completed: false,
    });
  }

  // 3. Live & recently-active unbound Agents
  const convIdleCandidates: NotebookTask[] = [];
  const globalIdleCandidates: NotebookTask[] = [];
  for (const s of input.sessions) {
    if (!isVisibleWorkerSession(s, input.mainSid)) continue;
    const key = `${s.machine_id}/${s.session_id}`;
    if (claimed.has(key)) continue;
    const ref = makeAgentRef(s.machine_id, s.session_id);
    const watch = watchOfAgent(s.machine_id, s.session_id);
    const updatedAt = Math.max(sessionUpdatedMs(s), watch ? Math.max(parseIsoMs(watch.last_progress_at), parseIsoMs(watch.dispatched_at)) : 0);
    const dismissedAt = input.dismissedAgents?.get(key);
    const watchFresh = Boolean(watch && (!dismissedAt || parseIsoMs(watch.dispatched_at) > dismissedAt || watch.saw_working));
    if (dismissedAt && !ref.hasAsk && !watchFresh) {
      // Stay dismissed until explicitly restored, or until a fresh active turn starts after dismissal.
      if (ref.state !== "working" || updatedAt <= dismissedAt + 60_000) continue;
    }
    const belongsToConv = Boolean(watch || input.conversationAgentIds?.has(s.session_id));
    const watchStalled = Boolean(watch && (watch.stall_stage ?? 0) > 0);
    if (ref.hasAsk || ref.state === "needs_you" || watchStalled || ref.state === "working") {
      claimed.add(key);
      claimedSids.add(s.session_id);
      out.push({
        id: `agent:${key}`,
        source: "agent",
        title: ref.title,
        note: ref.activity || watch?.note || (watchStalled ? "长时间无更新，等待检查" : ""),
        tone: ref.hasAsk || ref.state === "needs_you" || watchStalled ? "attn" : "active",
        phases: [],
        progressDone: 0,
        progressInProgress: 0,
        progressTotal: 0,
        agents: [ref],
        updatedAt,
        completed: false,
      });
    } else if (watch) {
      claimed.add(key);
      claimedSids.add(s.session_id);
      out.push({
        id: `agent:${key}`,
        source: "agent",
        title: ref.title,
        note: ref.activity || watch.note || (watch.saw_working ? "工作中…" : "已监听进展"),
        tone: watch.saw_working ? "active" : "idle",
        phases: [],
        progressDone: 0,
        progressInProgress: 0,
        progressTotal: 0,
        agents: [ref],
        updatedAt: updatedAt || now,
        completed: false,
      });
    } else if (ref.state !== "offline" && updatedAt > 0) {
      const age = now - updatedAt;
      if (belongsToConv && age <= CONV_IDLE_WINDOW_MS) {
        claimed.add(key);
        claimedSids.add(s.session_id);
        convIdleCandidates.push({
          id: `agent:${key}`,
          source: "agent",
          title: ref.title,
          note: ref.activity || "",
          tone: "idle",
          phases: [],
          progressDone: 0,
          progressInProgress: 0,
          progressTotal: 0,
          agents: [ref],
          updatedAt,
          completed: false,
        });
      } else if (age <= RECENT_IDLE_WINDOW_MS) {
        claimed.add(key);
        claimedSids.add(s.session_id);
        globalIdleCandidates.push({
          id: `agent:${key}`,
          source: "agent",
          title: ref.title,
          note: ref.activity || "",
          tone: "idle",
          phases: [],
          progressDone: 0,
          progressInProgress: 0,
          progressTotal: 0,
          agents: [ref],
          updatedAt,
          completed: false,
        });
      }
    }
  }
  globalIdleCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
  out.push(...convIdleCandidates, ...globalIdleCandidates.slice(0, MAX_RECENT_IDLE_AGENTS));

  // 4. Guarantee every actively watched Agent owned by this conversation appears even if its session row
  // is off-page in paged `sessions_list` or hasn't arrived yet.
  for (const w of input.watchedAgents ?? []) {
    if (!w?.session_id) continue;
    const key = `${w.machine_id}/${w.session_id}`;
    if (claimed.has(key) || claimedSids.has(w.session_id)) continue;
    claimed.add(key);
    claimedSids.add(w.session_id);
    const stalled = (w.stall_stage ?? 0) > 0;
    const ref: NotebookAgentRef = {
      machineId: w.machine_id,
      sessionId: w.session_id,
      title: w.label || w.session_id.slice(0, 12),
      machineName: w.machine_name
        ? (w.machine_name.split("·")[0]?.trim() || w.machine_name).slice(0, 14)
        : w.machine_id
          ? shortMachineLabel(input.machines, w.machine_id)
          : "",
      state: w.saw_working ? "working" : "idle",
      activity: w.note || undefined,
      hasAsk: false,
    };
    out.push({
      id: `agent:${key}`,
      source: "agent",
      title: ref.title,
      note: w.note || (stalled ? "长时间无更新，等待检查" : w.saw_working ? "工作中…" : "已监听进展"),
      tone: stalled ? "attn" : w.saw_working ? "active" : "idle",
      phases: [],
      progressDone: 0,
      progressInProgress: 0,
      progressTotal: 0,
      agents: [ref],
      updatedAt: Math.max(parseIsoMs(w.last_progress_at), parseIsoMs(w.dispatched_at)) || now,
      completed: false,
    });
  }

  out.sort(
    (a, b) =>
      TONE_RANK[a.tone] - TONE_RANK[b.tone] ||
      (isTaskWatched(b) ? 1 : 0) - (isTaskWatched(a) ? 1 : 0) ||
      b.updatedAt - a.updatedAt ||
      a.title.localeCompare(b.title),
  );
  return out;
}

/** Computes a visual progress ring ratio (0..1) like Collie's taskRingSVG. */
export function taskProgressRatio(done: number, doing: number, total: number, tone: NotebookTone): number {
  if (total <= 0) return 0;
  if (done >= total) return 1;
  const raw = (done + doing * 0.45) / total;
  if (done === 0 && (doing > 0 || tone === "active" || tone === "attn")) {
    return Math.max(0.22, Math.min(0.95, raw));
  }
  return raw > 0 ? Math.max(0.18, Math.min(0.95, raw)) : 0;
}

function isIgnoredArtifactPath(p: string): boolean {
  const low = p.trim().toLowerCase();
  if (!low || low.startsWith("http://") || low.startsWith("https://")) return true;
  if (low.startsWith("/api/") || low.startsWith("/hooks/")) return true;
  if (low.includes("/.persona/web/") || low.includes("/.persona/bin/") || low.includes("/.persona/assistant/tasks/") || low.includes("/node_modules/")) return true;
  return false;
}

function sameLocalDay(iso: string | undefined, now: Date): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

/** Extracts deduplicated local file paths mentioned in today's assistant replies. */
export function extractTodayArtifacts(items: readonly Item[], now = new Date(), max = 12): NotebookArtifact[] {
  const byPath = new Map<string, NotebookArtifact>();
  const hasTodayStamped = items.some((it) => it.role === "assistant" && sameLocalDay(it.ts, now));
  const candidates = hasTodayStamped
    ? items.filter((it) => it.role === "assistant" && (!it.ts || sameLocalDay(it.ts, now)))
    : items.filter((it) => it.role === "assistant").slice(-20);

  for (let i = candidates.length - 1; i >= 0; i--) {
    const it = candidates[i];
    if (it.kind !== "text" || !it.text) continue;
    ARTIFACT_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ARTIFACT_PATH_RE.exec(it.text)) !== null) {
      const path = m[1].trim();
      if (isIgnoredArtifactPath(path) || byPath.has(path)) continue;
      const name = path.split("/").filter(Boolean).at(-1) ?? path;
      const dot = name.lastIndexOf(".");
      const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
      byPath.set(path, { path, name, ext, itemId: it.id, at: it.ts });
      if (byPath.size >= max) return [...byPath.values()];
    }
  }
  return [...byPath.values()];
}

const MATCH_STOPWORDS = new Set([
  "任务", "处理", "排查", "修复", "继续", "更新", "检查", "确认", "进行", "完成", "查看", "问题", "测试",
  "the", "and", "for", "with", "from", "this", "that", "task", "fix", "check", "update", "run",
]);

function extractMatchTokens(text: string): string[] {
  const out = new Set<string>();
  // ASCII words / identifiers >= 3 chars (e.g. d13, webparser, lmspider, maso, rewind)
  for (const m of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9_-]{2,}/g)) {
    const tok = m[0];
    if (!MATCH_STOPWORDS.has(tok)) out.add(tok);
  }
  // CJK contiguous runs (keep 2-6 char phrases if not generic stopwords)
  for (const m of text.matchAll(/[\u4e00-\u9fff]{2,8}/g)) {
    const tok = m[0];
    if (!MATCH_STOPWORDS.has(tok)) out.add(tok.toLowerCase());
  }
  return [...out];
}

/** Filters loaded main-conversation messages relevant to one NotebookTask for the Single-Task Focus Drawer. */
export function filterMessagesForTask(task: NotebookTask, items: readonly Item[], max = 40): NotebookMatchedMessage[] {
  const exactNeedles = new Set<string>();
  const slug = task.fileName?.replace(/\.md$/i, "").toLowerCase();
  if (slug && slug.length >= 3 && !slug.startsWith("task-")) exactNeedles.add(slug);
  for (const a of task.agents) {
    if (a.sessionId) {
      exactNeedles.add(a.sessionId.toLowerCase());
      const shortId = a.sessionId.replace(/^agy-/, "").slice(0, 8).toLowerCase();
      if (shortId.length >= 6) exactNeedles.add(shortId);
    }
    if (a.title && a.title.length >= 4) exactNeedles.add(a.title.toLowerCase());
  }

  const titleTokens = extractMatchTokens([task.title, ...task.agents.map((a) => a.title)].join(" "));
  const minTokenHits = titleTokens.length >= 2 ? 2 : 1;

  const matched: NotebookMatchedMessage[] = [];
  for (const it of items) {
    if (it.kind !== "text" || !it.text?.trim()) continue;
    if (it.role !== "user" && it.role !== "assistant") continue;
    const raw = it.text.trim();
    const low = raw.toLowerCase();
    let hit = false;
    for (const needle of exactNeedles) {
      if (low.includes(needle)) {
        hit = true;
        break;
      }
    }
    if (!hit && titleTokens.length > 0) {
      let hits = 0;
      for (const tok of titleTokens) {
        if (low.includes(tok)) {
          hits++;
          if (hits >= minTokenHits) {
            hit = true;
            break;
          }
        }
      }
    }
    if (!hit) continue;
    matched.push({
      id: it.id || `${it.role}:${it.ts ?? matched.length}`,
      itemId: it.id,
      isUser: it.role === "user",
      text: plainMarkdown(raw).slice(0, 260),
      ts: it.ts,
    });
  }
  return matched.slice(-max);
}

const AGENT_ACTION_TOOLS = new Set([
  "agent_send",
  "agent_start",
  "agent_watch",
  "agent_unwatch",
  "agent_read",
  "agent_interrupt",
  "agent_resume",
]);
const PERSONA_CONTEXT_BLOCK_RE = /<persona-context>[\s\S]*?<\/persona-context>/gi;

function extractToolUseName(it: Item): string {
  const rawTool = typeof it.tool_name === "string" ? it.tool_name : "";
  if (rawTool) {
    const cleaned = rawTool.trim().toLowerCase().replace(/^.*__/, "");
    if (cleaned) return cleaned;
  }
  if (it.tool_input && typeof it.tool_input === "object" && !Array.isArray(it.tool_input)) {
    const obj = it.tool_input as Record<string, unknown>;
    const candidate = obj.ToolName ?? obj.tool_name ?? obj.tool ?? obj.name;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().toLowerCase().replace(/^.*__/, "");
    }
  }
  return "";
}

/** Collects lowercase text from conversation items that genuinely attribute an Agent to this conversation:
 *  ignores `tool_result` (which includes `agents_list` dumps of unrelated sessions) and `<persona-context>` snapshots,
 *  and only inspects `tool_use` inputs for targeted agent-action tools (`agent_send`, `agent_start`, `agent_watch`, ...). */
function collectAgentRelevantText(items: readonly Item[]): string {
  const parts: string[] = [];
  for (const it of items) {
    if (it.kind === "tool_result" || it.kind === "thinking") continue;
    if (it.kind === "tool_use") {
      if (!it.tool_input) continue;
      const name = extractToolUseName(it);
      if (name && !AGENT_ACTION_TOOLS.has(name)) continue;
      parts.push(JSON.stringify(it.tool_input));
      continue;
    }
    if (it.text) {
      const stripped = it.text.replace(PERSONA_CONTEXT_BLOCK_RE, " ");
      if (stripped.trim()) parts.push(stripped);
    }
  }
  return parts.join("\n").toLowerCase();
}

/** Extracts known worker session IDs genuinely dispatched, watched, or referenced in `items`. */
export function extractReferencedSessionIds(items: readonly Item[], sessions: readonly Session[]): string[] {
  if (!items.length || !sessions.length) return [];
  const haystack = collectAgentRelevantText(items);
  if (!haystack) return [];
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    if (!s.session_id || s.assistant || seen.has(s.session_id)) continue;
    const full = s.session_id.toLowerCase();
    const shortId = full.replace(/^agy-/, "").slice(0, 8);
    if (haystack.includes(full) || (shortId.length >= 8 && haystack.includes(shortId))) {
      seen.add(s.session_id);
      matched.push(s.session_id);
    }
  }
  return matched;
}

/** Filters `tasks` to those owned by or referenced in a specific Persona conversation (`sid`). */
export function filterTasksForConversation(
  tasks: readonly NotebookTask[],
  sid: string,
  items: readonly Item[],
  opts: { isMain?: boolean; knownAgentIds?: ReadonlySet<string> } = {},
): NotebookTask[] {
  if (!sid) return [...tasks];
  // Build a single lowercase haystack of dialogue + targeted agent tool calls (excluding `agents_list` tool results).
  const haystack = collectAgentRelevantText(items);

  return tasks.filter((task) => {
    if (task.conversation === sid) return true;
    if (task.conversation && task.conversation !== sid) return false;
    if (task.todo && (task.todo.origin === sid || task.todo.supervision?.supervisor === sid)) return true;
    // Untagged `tasks/*.md` created by the main Super Agent belongs to main by default.
    if (task.source === "markdown" && !task.conversation && opts.isMain) return true;
    if (opts.knownAgentIds && opts.knownAgentIds.size > 0) {
      for (const a of task.agents) {
        if (a.sessionId && opts.knownAgentIds.has(a.sessionId)) return true;
      }
    }
    if (!haystack) return false;
    for (const a of task.agents) {
      if (!a.sessionId) continue;
      const full = a.sessionId.toLowerCase();
      if (haystack.includes(full)) return true;
      const shortId = full.replace(/^agy-/, "").slice(0, 8);
      if (shortId.length >= 8 && haystack.includes(shortId)) return true;
    }
    if (task.source === "markdown" && task.title.length >= 3 && haystack.includes(task.title.toLowerCase())) {
      return true;
    }
    return false;
  });
}

/** Formats a short Chinese countdown for upcoming enabled timers. */
export function formatTimerCountdown(nextMs: number, now = Date.now()): string {
  const diffMin = Math.round((nextMs - now) / 60_000);
  if (diffMin <= 0) return "即将触发";
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  return `${days} 天后`;
}
