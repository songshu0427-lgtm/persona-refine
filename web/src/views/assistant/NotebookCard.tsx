// Collie-inspired floating right-hand "小本本" (Notebook) card for Persona's main conversation:
// aggregates active `tasks/*.md` cards, open todos, live/recent Agents, message bookmarks,
// today's local file artifacts, and upcoming enabled routines.
import { memo, useEffect, useMemo, useState } from "react";
import { setRoute } from "../../lib/feed";
import { openAgent } from "../../lib/handoff";
import { activeComposer, addContext, newContext } from "../../lib/links";
import {
  extractTodayArtifacts,
  filterTasksForConversation,
  formatTimerCountdown,
  taskProgressRatio,
  type NotebookTask,
  type NotebookTimer,
  type NotebookTone,
} from "../../lib/assistant-notebook";
import { pinTimeInfo, removePin, useNotebookPins, type NotebookPin, type PinTimeGroup } from "../../lib/notebook-pins";
import { openPanel } from "../../lib/panel";
import { navigate } from "../../lib/router";
import {
  archiveNotebookTask,
  createNotebookTask,
  deleteNotebookTask,
  noteConversationAgents,
  restoreArchivedTaskFile,
  restoreDismissedNotebookAgents,
  toggleNotebookPhase,
  unwatchNotebookAgent,
  type ArchivedTaskFile,
} from "../../lib/use-notebook";
import type { Item, RouterWatch } from "../../lib/types";
import { Button, cx, IconButton, toast } from "../../ui/atoms";
import { Icon } from "../../ui/icons";

const COMPACT_TASKS = 5;
const COMPACT_PINS = 4;
const EXPANDED_STORAGE_KEY = "persona.notebook.expanded";

type NotebookTab = "tasks" | "pins";

function formatDateBadge(now = new Date()): string {
  const wds = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${now.getMonth() + 1}/${now.getDate()} ${wds[now.getDay()]}`;
}

function ProgressRing({ done, doing, total, tone }: { done: number; doing: number; total: number; tone: NotebookTone }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const ratio = taskProgressRatio(done, doing, total, tone);
  const offset = c * (1 - ratio);
  const strokeClass =
    tone === "done" || done >= total
      ? "text-green"
      : tone === "attn"
        ? "text-attention"
        : tone === "active"
          ? "text-accent"
          : "text-ink-3";
  return (
    <svg viewBox="0 0 18 18" className={cx("size-[18px] shrink-0 -rotate-90", strokeClass)} aria-hidden="true">
      <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2.2" />
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

function ToneDot({ tone }: { tone: NotebookTone }) {
  if (tone === "done") return <Icon name="check" size={13} stroke={2.4} className="shrink-0 text-green" />;
  return (
    <span className="relative flex size-[18px] shrink-0 items-center justify-center" aria-hidden="true">
      {(tone === "attn" || tone === "active") && (
        <span
          className={cx(
            "absolute size-2.5 animate-ping rounded-full opacity-35",
            tone === "attn" ? "bg-attention" : "bg-accent",
          )}
        />
      )}
      <span
        className={cx(
          "relative size-2 rounded-full",
          tone === "attn" ? "bg-attention" : tone === "active" ? "bg-accent" : "bg-ink-3/60",
        )}
      />
    </span>
  );
}

const PIN_GROUP_LABELS: Record<PinTimeGroup, string> = {
  today: "今天",
  yesterday: "昨天",
  week: "本周",
  earlier: "更早",
};

export interface NotebookCardProps {
  mid: string;
  sid: string;
  isMain?: boolean;
  draftKey: string;
  tasks: NotebookTask[];
  convAgentIds?: ReadonlySet<string>;
  watchedMap?: ReadonlyMap<string, RouterWatch>;
  archivedFiles?: ArchivedTaskFile[];
  timers: NotebookTimer[];
  items: readonly Item[];
  loading: boolean;
  dismissedCount?: number;
  drawer?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onJumpToItem: (itemId: string) => void;
}

export const NotebookCard = memo(function NotebookCard({
  mid,
  sid,
  isMain = true,
  draftKey,
  tasks,
  convAgentIds,
  watchedMap,
  archivedFiles = [],
  timers,
  items,
  loading,
  dismissedCount = 0,
  drawer = false,
  onClose,
  onRefresh,
  onJumpToItem,
}: NotebookCardProps) {
  const [tab, setTab] = useState<NotebookTab>("tasks");
  const [scope, setScope] = useState<"here" | "all">("here");
  useEffect(() => {
    setScope("here");
  }, [sid]);
  const [expanded, setExpanded] = useState(() => {
    try {
      return localStorage.getItem(EXPANDED_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newNote, setNewNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [timersOpen, setTimersOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Two-step inline confirmation for Archive / Delete so a single click never unexpectedly whisks a task away.
  const [pendingConfirm, setPendingConfirm] = useState<{ id: string; kind: "archive" | "delete" } | null>(null);

  useEffect(() => {
    if (!pendingConfirm) return;
    const timer = window.setTimeout(() => setPendingConfirm(null), 4000);
    return () => window.clearTimeout(timer);
  }, [pendingConfirm]);

  const pins = useNotebookPins(sid);
  const isExpanded = expanded || drawer;

  const toggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(EXPANDED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Esc closes narrow drawer overlay
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer, onClose]);

  const artifacts = useMemo(() => extractTodayArtifacts(items), [items]);
  const hereTasks = useMemo(
    () => filterTasksForConversation(tasks, sid, items, { isMain, knownAgentIds: convAgentIds }),
    [tasks, sid, items, isMain, convAgentIds],
  );
  const scopedTasks = scope === "here" ? hereTasks : tasks;
  const visibleTasks = isExpanded ? scopedTasks : scopedTasks.slice(0, COMPACT_TASKS);
  const hiddenTasksCount = Math.max(0, scopedTasks.length - visibleTasks.length);
  const visiblePins = isExpanded ? pins : pins.slice(0, COMPACT_PINS);
  const hiddenPinsCount = Math.max(0, pins.length - visiblePins.length);

  const groupedPins = useMemo(() => {
    const groups: Record<PinTimeGroup, NotebookPin[]> = { today: [], yesterday: [], week: [], earlier: [] };
    const now = new Date();
    for (const p of pins) {
      groups[pinTimeInfo(p.ts || p.pinnedAt, true, now).group].push(p);
    }
    return groups;
  }, [pins]);

  const handleCreate = async () => {
    const title = newTitle.trim();
    if (!title || saving) return;
    setSaving(true);
    try {
      await createNotebookTask(title, newNote.trim(), [], sid);
      setNewTitle("");
      setNewNote("");
      setAdding(false);
      toast(`已添加到小本本：${title}`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "创建任务卡失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async (task: NotebookTask) => {
    if (busyId) return;
    setPendingConfirm(null);
    setBusyId(task.id);
    try {
      const undo = await archiveNotebookTask(task);
      toast(
        `已归档「${task.title}」`,
        "ok",
        undo
          ? {
              label: "撤销",
              run: () => {
                void undo().then(
                  () => toast(`已恢复「${task.title}」`, "ok"),
                  (e) => toast(e instanceof Error ? e.message : "撤销失败", "error"),
                );
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "归档失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleUnwatch = async (machineId: string, sessionId: string, title: string) => {
    try {
      await unwatchNotebookAgent(machineId, sessionId, sid);
      toast(`已停止监听「${title}」（原 Agent 不受影响）`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "取消监听失败", "error");
    }
  };

  const handleDelete = async (task: NotebookTask) => {
    if (busyId) return;
    setPendingConfirm(null);
    setBusyId(task.id);
    try {
      const { outcome, undo } = await deleteNotebookTask(task, sid);
      toast(
        outcome === "deleted" ? `已删除「${task.title}」` : `已从小本本移除「${task.title}」（原会话不受影响）`,
        "ok",
        undo
          ? {
              label: "撤销",
              run: () => {
                void Promise.resolve(undo()).then(
                  () => toast(`已恢复「${task.title}」`, "ok"),
                  (e) => toast(e instanceof Error ? e.message : "撤销失败", "error"),
                );
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "删除失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleRestoreArchived = async (file: ArchivedTaskFile) => {
    if (busyId) return;
    setBusyId(file.path);
    try {
      await restoreArchivedTaskFile(file.path);
      toast(`已恢复「${file.title}」`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "恢复失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePhase = async (task: NotebookTask, lineIndex: number) => {
    try {
      await toggleNotebookPhase(task, lineIndex);
    } catch (e) {
      toast(e instanceof Error ? e.message : "更新阶段失败", "error");
    }
  };

  const handleRouteTask = (task: NotebookTask) => {
    if (task.source === "todo" && task.todo) {
      setRoute(sid, task.todo.id);
      activeComposer()?.focus();
      if (drawer) onClose();
      return;
    }
    const lead = task.agents[0];
    if (lead?.sessionId) noteConversationAgents(sid, [lead.sessionId]);
    const metaLines = [
      `任务：${task.title}`,
      task.note ? `当前进展：${task.note}` : "",
      lead ? `关联 Agent：${lead.machineId}/${lead.sessionId}（${lead.title}）` : "",
      task.filePath ? `任务卡：${task.filePath}` : "",
    ].filter(Boolean);
    addContext(draftKey, newContext("context", `任务 · ${task.title}`, lead?.machineName || "", metaLines.join("\n")));
    activeComposer()?.focus();
    toast(`已聚焦到「${task.title}」`, "ok");
    if (drawer) onClose();
  };

  const handleOpenFocus = (task: NotebookTask) => {
    if (drawer) onClose();
    openPanel({ kind: "notebook-focus", taskId: task.id, sid, mid });
  };

  const handleJumpPin = (pin: NotebookPin) => {
    if (drawer) onClose();
    onJumpToItem(pin.id);
  };

  const dateBadge = formatDateBadge();
  const attnCount = scopedTasks.filter((t) => t.tone === "attn").length;
  const activeCount = scopedTasks.filter((t) => t.tone === "attn" || t.tone === "active").length;

  const card = (
    <section
      aria-label="小本本"
      data-notebook-card
      className={cx(
        "flex min-h-0 flex-col overflow-hidden bg-surface text-ink",
        drawer
          ? "h-full w-[min(90vw,348px)] border-l border-line shadow-overlay"
          : cx(
              "max-h-[calc(100vh-116px)] rounded-[14px] border border-line/90 shadow-card transition-[width] duration-200",
              expanded ? "w-[332px]" : "w-[276px]",
            ),
      )}
    >
      {/* Header */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/70 px-3 py-2">
        <Icon name="notebook" size={14} className="shrink-0 text-ink-2" />
        <h2 className="text-[13px] font-semibold tracking-tight text-ink">小本本</h2>
        <span className="rounded-full bg-field px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 tabular-nums">
          {dateBadge}
        </span>
        <div className="flex-1" />
        <IconButton
          icon="plus"
          label="新建任务卡"
          size={24}
          iconSize={13}
          active={adding}
          onClick={() => {
            setTab("tasks");
            setAdding((v) => !v);
          }}
        />
        <IconButton icon="retry" label="刷新小本本" size={24} iconSize={13} onClick={onRefresh} />
        {!drawer && (
          <IconButton
            icon={expanded ? "collapse" : "expand"}
            label={expanded ? "收起为紧凑视图" : "展开详情"}
            size={24}
            iconSize={13}
            onClick={toggleExpanded}
          />
        )}
        <IconButton icon="x" label="隐藏小本本" size={24} iconSize={13} onClick={onClose} />
      </div>

      {/* Dual tabs: 任务 | 书签 + scope pill (本对话 / 全部) */}
      <div className="flex shrink-0 items-center gap-1 border-b border-line/60 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => setTab("tasks")}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
            tab === "tasks" ? "bg-ink text-surface" : "text-ink-2 hover:bg-hover",
          )}
        >
          <span>任务</span>
          {scopedTasks.length > 0 && (
            <span className={cx("text-[11px] tabular-nums", tab === "tasks" ? "text-surface/80" : attnCount > 0 ? "text-attention" : "text-ink-3")}>
              {activeCount > 0 ? `${activeCount}/${scopedTasks.length}` : scopedTasks.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setTab("pins")}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
            tab === "pins" ? "bg-ink text-surface" : "text-ink-2 hover:bg-hover",
          )}
        >
          <span>书签</span>
          {pins.length > 0 && (
            <span className={cx("text-[11px] tabular-nums", tab === "pins" ? "text-surface/80" : "text-ink-3")}>
              {pins.length}
            </span>
          )}
        </button>
        {tab === "tasks" && (
          <div className="ml-auto inline-flex items-center rounded-full bg-field p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setScope("here")}
              className={cx(
                "rounded-full px-2 py-0.5 font-medium transition-colors",
                scope === "here" ? "bg-surface text-ink shadow-hairline" : "text-ink-3 hover:text-ink-2",
              )}
            >
              本对话
            </button>
            <button
              type="button"
              onClick={() => setScope("all")}
              className={cx(
                "rounded-full px-2 py-0.5 font-medium transition-colors",
                scope === "all" ? "bg-surface text-ink shadow-hairline" : "text-ink-3 hover:text-ink-2",
              )}
            >
              全部
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {tab === "tasks" ? (
          <div className="flex flex-col gap-1 p-2">
            {/* Quick Add inline form */}
            {adding && (
              <div className="mb-1 flex flex-col gap-1.5 rounded-control border border-line bg-field p-2">
                <input
                  type="text"
                  autoFocus
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleCreate();
                    } else if (e.key === "Escape") {
                      setAdding(false);
                    }
                  }}
                  placeholder="任务标题（如 D13 英文扩跑）"
                  className="w-full rounded-[6px] border border-line bg-surface px-2 py-1 text-[12.5px] text-ink outline-none focus:border-accent"
                />
                <input
                  type="text"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleCreate();
                    }
                  }}
                  placeholder="当前进展或备注（可选）"
                  className="w-full rounded-[6px] border border-line bg-surface px-2 py-1 text-[12px] text-ink-2 outline-none focus:border-accent"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <Button size="sm" tone="quiet" onClick={() => setAdding(false)}>取消</Button>
                  <Button size="sm" tone="primary" disabled={!newTitle.trim() || saving} onClick={() => void handleCreate()}>
                    {saving ? "创建中…" : "添加"}
                  </Button>
                </div>
              </div>
            )}

            {visibleTasks.length === 0 ? (
              <div className="px-2 py-4 text-center text-[12px] leading-relaxed text-ink-3">
                {loading
                  ? "正在加载小本本…"
                  : scope === "here" && tasks.length > 0
                    ? <>当前对话暂无关联任务，可点 + 新建或切换「全部」查看全部 {tasks.length} 条。</>
                    : "暂无活跃任务。点右上角 + 记一条，或对话派活时自动汇总。"}
              </div>
            ) : (
              visibleTasks.map((task) => {
                const lead = task.agents[0];
                const watch =
                  lead && watchedMap
                    ? watchedMap.get(`${lead.machineId}/${lead.sessionId}`) ?? watchedMap.get(lead.sessionId)
                    : undefined;
                const canArchive = task.source === "markdown" || task.source === "todo";
                return (
                  <div
                    key={task.id}
                    data-notebook-task={task.id}
                    className={cx(
                      "group/nb relative flex flex-col gap-1 rounded-[10px] px-2 py-1.5 transition-colors hover:bg-hover",
                      task.tone === "attn" && "bg-attention/5 hover:bg-attention/10",
                    )}
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      <div className="mt-0.5 shrink-0">
                        {task.progressTotal > 0 ? (
                          <ProgressRing
                            done={task.progressDone}
                            doing={task.progressInProgress}
                            total={task.progressTotal}
                            tone={task.tone}
                          />
                        ) : (
                          <ToneDot tone={task.tone} />
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleOpenFocus(task)}
                        className="min-w-0 flex-1 text-left"
                        title={`${task.title}${task.note ? ` — ${task.note}` : ""}`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cx(
                              "min-w-0 flex-1 truncate text-[12.5px] leading-snug",
                              task.tone === "attn" || task.tone === "active" ? "font-semibold text-ink" : "font-medium text-ink-2",
                              task.completed && "line-through opacity-70",
                            )}
                          >
                            {task.title}
                          </span>
                          {task.progressTotal > 0 && (
                            <span className="shrink-0 text-[10.5px] text-ink-3 tabular-nums">
                              {task.progressDone}/{task.progressTotal}
                            </span>
                          )}
                        </div>
                        {(task.note || lead) && (
                          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-3">
                            {lead?.machineName && (
                              <span className="shrink-0 rounded bg-field px-1 py-px text-[10px] text-ink-2">
                                {lead.machineName}
                              </span>
                            )}
                            {watch && (
                              <span
                                className={cx(
                                  "shrink-0 rounded px-1 py-px text-[10px] font-medium",
                                  (watch.stall_stage ?? 0) > 0
                                    ? "bg-attention/15 text-attention"
                                    : "bg-accent/12 text-accent",
                                )}
                                title={
                                  (watch.stall_stage ?? 0) > 0
                                    ? "持续运行但长时间无更新，将自动提醒检查"
                                    : "本对话正在自动监听进展，跑完或卡住会自动回调"
                                }
                              >
                                {(watch.stall_stage ?? 0) > 0 ? "无更新" : "盯住"}
                              </span>
                            )}
                            <span className="min-w-0 truncate">
                              {task.note || (lead?.state === "working" ? "工作中…" : lead?.state === "needs_you" ? "等你处理" : "最近活跃")}
                            </span>
                          </div>
                        )}
                      </button>
                      {/* Hover quick actions */}
                      <div
                        className={cx(
                          "absolute top-1 right-1 flex shrink-0 items-center gap-0.5 rounded-[7px] bg-surface/95 px-0.5 py-0.5 shadow-hairline backdrop-blur-xs transition-opacity [@media(hover:none)]:static [@media(hover:none)]:bg-transparent [@media(hover:none)]:p-0 [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none",
                          pendingConfirm?.id === task.id ? "opacity-100" : "opacity-0 group-hover/nb:opacity-100 focus-within:opacity-100",
                        )}
                      >
                        {pendingConfirm?.id === task.id ? (
                          <>
                            <button
                              type="button"
                              disabled={busyId === task.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (pendingConfirm.kind === "archive") void handleArchive(task);
                                else void handleDelete(task);
                              }}
                              className={cx(
                                "rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-40",
                                pendingConfirm.kind === "delete" ? "bg-red hover:opacity-90" : "bg-ink hover:opacity-90",
                              )}
                            >
                              {pendingConfirm.kind === "delete" ? "确认删除" : "确认归档"}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingConfirm(null);
                              }}
                              className="rounded-[5px] px-1 py-0.5 text-[11px] text-ink-2 hover:bg-hover-2"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            {watch && lead && lead.machineId && (
                              <button
                                type="button"
                                title="停止监听（不影响原 Agent）"
                                aria-label={`停止监听：${lead.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleUnwatch(lead.machineId, lead.sessionId, lead.title || task.title);
                                }}
                                className="flex size-6 items-center justify-center rounded-[6px] text-accent hover:bg-hover-2 hover:text-ink"
                              >
                                <Icon name="bell" size={12.5} />
                              </button>
                            )}
                            {lead && lead.machineId && (
                              <button
                                type="button"
                                title={`打开 Agent 监工：${lead.title}`}
                                aria-label={`打开 Agent 监工：${lead.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (drawer) onClose();
                                  openAgent(lead.machineId, lead.sessionId);
                                }}
                                className="flex size-6 items-center justify-center rounded-[6px] text-ink-3 hover:bg-hover-2 hover:text-ink"
                              >
                                <Icon name="agent" size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              title="聚焦到输入框发消息"
                              aria-label="聚焦到输入框发消息"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRouteTask(task);
                              }}
                              className="flex size-6 items-center justify-center rounded-[6px] text-ink-3 hover:bg-hover-2 hover:text-accent"
                            >
                              <Icon name="send" size={12} />
                            </button>
                            {canArchive && (
                              <button
                                type="button"
                                disabled={busyId === task.id}
                                title="完成并归档（需二次确认，支持撤销）"
                                aria-label="完成并归档"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPendingConfirm({ id: task.id, kind: "archive" });
                                }}
                                className="flex size-6 items-center justify-center rounded-[6px] text-ink-3 hover:bg-hover-2 hover:text-green disabled:opacity-40"
                              >
                                <Icon name="check" size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyId === task.id}
                              title={task.source === "agent" ? "从小本本移除（不影响原会话）" : "删除（需二次确认）"}
                              aria-label={task.source === "agent" ? "从小本本移除" : "删除"}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (task.source === "agent") void handleDelete(task);
                                else setPendingConfirm({ id: task.id, kind: "delete" });
                              }}
                              className="flex size-6 items-center justify-center rounded-[6px] text-ink-3 hover:bg-hover-2 hover:text-red disabled:opacity-40"
                            >
                              <Icon name={task.source === "agent" ? "x" : "trash"} size={12} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Expanded mode: inline phase checklist preview */}
                    {isExpanded && task.phases.length > 0 && (
                      <ul className="mt-0.5 flex flex-col gap-0.5 pl-6">
                        {task.phases.slice(0, 5).map((ph) => (
                          <li key={ph.lineIndex}>
                            <button
                              type="button"
                              onClick={() => void handleTogglePhase(task, ph.lineIndex)}
                              className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] hover:bg-hover-2"
                            >
                              <span
                                className={cx(
                                  "flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border text-[9px]",
                                  ph.status === "done"
                                    ? "border-green bg-green text-white"
                                    : ph.status === "doing"
                                      ? "border-accent text-accent"
                                      : "border-ink-3/50 text-transparent",
                                )}
                              >
                                {ph.status === "done" ? "✓" : ph.status === "doing" ? "•" : ""}
                              </span>
                              <span className={cx("min-w-0 truncate", ph.status === "done" ? "text-ink-3 line-through" : "text-ink-2")}>
                                {ph.text}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })
            )}

            {hiddenTasksCount > 0 && (
              <button
                type="button"
                onClick={toggleExpanded}
                className="mt-0.5 rounded-[8px] px-2 py-1 text-center text-[11.5px] font-medium text-ink-3 hover:bg-hover hover:text-ink-2"
              >
                展开全部（+{hiddenTasksCount} 条）
              </button>
            )}
            {dismissedCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  restoreDismissedNotebookAgents(sid);
                  toast("已恢复小本本中移除的会话", "ok");
                }}
                className="mt-0.5 rounded-[8px] px-2 py-1 text-center text-[11px] text-ink-3 hover:bg-hover hover:text-ink-2"
              >
                恢复已移除会话（{dismissedCount}）
              </button>
            )}
          </div>
        ) : (
          /* Bookmarks tab */
          <div className="flex flex-col gap-1 p-2">
            {pins.length === 0 ? (
              <div className="px-2 py-4 text-center text-[12px] leading-relaxed text-ink-3">
                暂无书签。悬停主对话消息点书签图标，重要结论一键收藏直达。
              </div>
            ) : !isExpanded ? (
              <>
                {visiblePins.map((pin) => (
                  <PinRow key={pin.id} pin={pin} grouped={false} onJump={handleJumpPin} onRemove={(id) => removePin(sid, id)} />
                ))}
                {hiddenPinsCount > 0 && (
                  <button
                    type="button"
                    onClick={toggleExpanded}
                    className="mt-0.5 rounded-[8px] px-2 py-1 text-center text-[11.5px] font-medium text-ink-3 hover:bg-hover hover:text-ink-2"
                  >
                    展开全部书签（+{hiddenPinsCount} 条）
                  </button>
                )}
              </>
            ) : (
              (["today", "yesterday", "week", "earlier"] as PinTimeGroup[]).map((grp) => {
                const list = groupedPins[grp];
                if (!list.length) return null;
                return (
                  <div key={grp} className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1.5 pb-0.5 text-[10.5px] font-medium text-ink-3">{PIN_GROUP_LABELS[grp]}</div>
                    {list.map((pin) => (
                      <PinRow key={pin.id} pin={pin} grouped={grp === "today" || grp === "yesterday"} onJump={handleJumpPin} onRemove={(id) => removePin(sid, id)} />
                    ))}
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Collapsible Reference Footer: Archived Tasks, Today's Artifacts & Upcoming Timers */}
        {(archivedFiles.length > 0 || artifacts.length > 0 || timers.length > 0) && (
          <div className="border-t border-line/70 px-2 py-1.5">
            {archivedFiles.length > 0 && (
              <div className="mb-0.5">
                <button
                  type="button"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="flex w-full items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[11.5px] font-medium text-ink-2 hover:bg-hover"
                >
                  <Icon name={archivedOpen ? "chevron" : "chevronRight"} size={12} className="shrink-0 text-ink-3" />
                  <Icon name="archive" size={12} className="shrink-0 text-ink-3" />
                  <span className="flex-1">已归档任务卡</span>
                  <span className="text-[11px] text-ink-3 tabular-nums">{archivedFiles.length}</span>
                </button>
                {archivedOpen && (
                  <ul className="mt-0.5 flex flex-col gap-0.5 pl-2">
                    {archivedFiles.slice(0, 12).map((f) => (
                      <li key={f.path} className="flex items-center gap-1 rounded-[7px] px-1.5 py-1 hover:bg-hover">
                        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-3" title={f.name}>{f.title}</span>
                        <button
                          type="button"
                          disabled={busyId === f.path}
                          onClick={() => void handleRestoreArchived(f)}
                          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-hover-2 disabled:opacity-40"
                        >
                          恢复
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {artifacts.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setArtifactsOpen((v) => !v)}
                  className="flex w-full items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[11.5px] font-medium text-ink-2 hover:bg-hover"
                >
                  <Icon name={artifactsOpen ? "chevron" : "chevronRight"} size={12} className="shrink-0 text-ink-3" />
                  <Icon name="file" size={12} className="shrink-0 text-ink-3" />
                  <span className="flex-1">今日产物</span>
                  <span className="text-[11px] text-ink-3 tabular-nums">{artifacts.length}</span>
                </button>
                {artifactsOpen && (
                  <ul className="mt-0.5 flex flex-col gap-0.5 pl-2">
                    {artifacts.slice(0, isExpanded ? 12 : 4).map((art) => (
                      <li key={art.path}>
                        <button
                          type="button"
                          title={art.path}
                          onClick={() => {
                            if (drawer) onClose();
                            openPanel({ kind: "file", mid, path: art.path, sid });
                          }}
                          className="flex w-full min-w-0 items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[11.5px] text-ink-2 hover:bg-hover hover:text-ink"
                        >
                          <span className="min-w-0 flex-1 truncate">{art.name}</span>
                          {art.ext && <span className="shrink-0 rounded bg-field px-1 text-[10px] text-ink-3 uppercase">{art.ext}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {timers.length > 0 && (
              <div className={artifacts.length > 0 ? "mt-0.5" : undefined}>
                <button
                  type="button"
                  onClick={() => setTimersOpen((v) => !v)}
                  className="flex w-full items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[11.5px] font-medium text-ink-2 hover:bg-hover"
                >
                  <Icon name={timersOpen ? "chevron" : "chevronRight"} size={12} className="shrink-0 text-ink-3" />
                  <Icon name="clock" size={12} className="shrink-0 text-ink-3" />
                  <span className="flex-1">近期定时</span>
                  <span className="text-[11px] text-ink-3 tabular-nums">{timers.length}</span>
                </button>
                {timersOpen && (
                  <ul className="mt-0.5 flex flex-col gap-0.5 pl-2">
                    {timers.slice(0, isExpanded ? 6 : 3).map((tm) => (
                      <li key={tm.id}>
                        <button
                          type="button"
                          title={tm.cronText ? `${tm.title} · ${tm.cronText}` : tm.title}
                          onClick={() => {
                            if (drawer) onClose();
                            navigate({ name: "routines" });
                          }}
                          className="flex w-full min-w-0 items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[11.5px] text-ink-2 hover:bg-hover hover:text-ink"
                        >
                          <span className="min-w-0 flex-1 truncate">{tm.title}</span>
                          <span className="shrink-0 text-[10.5px] text-ink-3 tabular-nums">{formatTimerCountdown(tm.nextMs)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );

  if (drawer) {
    return (
      <div className="fixed inset-0 z-40 flex justify-end">
        <button
          type="button"
          aria-label="关闭小本本"
          onClick={onClose}
          className="absolute inset-0 bg-black/25 backdrop-blur-[1px]"
        />
        <div className="relative z-10 flex h-full">{card}</div>
      </div>
    );
  }

  return (
    <aside aria-label="小本本" className="hidden shrink-0 flex-col justify-start py-3 pr-4 pl-1 xl:flex">
      {card}
    </aside>
  );
});

function PinRow({
  pin,
  grouped,
  onJump,
  onRemove,
}: {
  pin: NotebookPin;
  grouped: boolean;
  onJump: (pin: NotebookPin) => void;
  onRemove: (id: string) => void;
}) {
  const ti = pinTimeInfo(pin.ts || pin.pinnedAt, grouped);
  return (
    <div className="group/pin flex min-w-0 items-center gap-1.5 rounded-[8px] px-2 py-1.5 transition-colors hover:bg-hover">
      <Icon name="bookmarkFilled" size={12} className="shrink-0 text-accent" />
      <button
        type="button"
        title={pin.summary}
        onClick={() => onJump(pin)}
        className="min-w-0 flex-1 truncate text-left text-[12px] text-ink hover:text-accent"
      >
        {pin.summary}
      </button>
      {ti.label && <span className="shrink-0 text-[10.5px] text-ink-3 tabular-nums">{ti.label}</span>}
      <button
        type="button"
        title="取消书签"
        aria-label="取消书签"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(pin.id);
        }}
        className="flex size-5 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 transition-opacity hover:bg-hover-2 hover:text-ink group-hover/pin:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <Icon name="x" size={11} />
      </button>
    </div>
  );
}
