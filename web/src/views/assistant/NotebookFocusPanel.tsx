// Phase 2 Single-Task Focus Drawer ("单任务聚焦视角") opened in Persona's SidePanel
// when clicking a task in the Notebook card: interactive phase checklist, bound Agents
// with one-click supervision, filtered main-chat stream for only this task, and a
// quick follow-up composer (send directly to bound Agent or route through main chat).
import { useMemo, useState } from "react";
import { api, enc, errorText } from "../../lib/api";
import { clock, uuid } from "../../lib/format";
import { openAgent } from "../../lib/handoff";
import { filterMessagesForTask } from "../../lib/assistant-notebook";
import { openPanel } from "../../lib/panel";
import {
  archiveNotebookTask,
  deleteNotebookTask,
  toggleNotebookPhase,
  useMainNotebookBridge,
  useNotebookData,
} from "../../lib/use-notebook";
import { Button, cx, IconButton, toast } from "../../ui/atoms";
import { PanelHeader } from "../../ui/PanelHeader";
import { StatusMark } from "../../ui/StatusMark";

export function NotebookFocusPanel({
  taskId,
  sid,
  mid,
  onClose,
}: {
  taskId: string;
  sid: string;
  mid: string;
  onClose: () => void;
}) {
  const { tasks, tasksDir, machineId } = useNotebookData({ mid, mainSid: sid, active: true });
  const bridge = useMainNotebookBridge();
  const task = useMemo(() => tasks.find((t) => t.id === taskId), [tasks, taskId]);

  const [replyText, setReplyText] = useState("");
  const [target, setTarget] = useState<"main" | "agent">("main");
  const [sending, setSending] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [confirmKind, setConfirmKind] = useState<"archive" | "delete" | null>(null);

  const primaryAgent = useMemo(
    () => task?.agents.find((a) => a.machineId && a.session?.capabilities?.send !== false) ?? task?.agents[0],
    [task],
  );
  const canSendDirect = Boolean(primaryAgent?.machineId && primaryAgent.sessionId);

  const matchedMessages = useMemo(() => {
    if (!task || !bridge || bridge.sid !== sid) return [];
    return filterMessagesForTask(task, bridge.items, 40);
  }, [task, bridge, sid]);

  if (!task) {
    return (
      <>
        <PanelHeader icon="notebook" title="任务聚焦" onClose={onClose} />
        <div className="p-5 text-[13px] text-ink-2">该任务已归档或不存在。</div>
      </>
    );
  }

  const subtitleParts: string[] = [];
  if (task.progressTotal > 0) subtitleParts.push(`进度 ${task.progressDone}/${task.progressTotal}`);
  if (task.agents.length > 0) subtitleParts.push(`${task.agents.length} 个关联 Agent`);
  if (task.source === "markdown" && task.fileName) subtitleParts.push(task.fileName);

  const handleTogglePhase = async (lineIndex: number) => {
    try {
      await toggleNotebookPhase(task, lineIndex);
    } catch (e) {
      toast(e instanceof Error ? e.message : "更新阶段失败", "error");
    }
  };

  const handleArchive = async () => {
    if (archiving) return;
    setConfirmKind(null);
    setArchiving(true);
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
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "归档失败", "error");
    } finally {
      setArchiving(false);
    }
  };

  const handleDelete = async () => {
    if (archiving) return;
    setConfirmKind(null);
    setArchiving(true);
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
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "删除失败", "error");
    } finally {
      setArchiving(false);
    }
  };

  const handleSend = async () => {
    const text = replyText.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      if (target === "agent" && primaryAgent?.machineId) {
        await api(`/machines/${enc(primaryAgent.machineId)}/sessions/${enc(primaryAgent.sessionId)}/messages`, {
          method: "POST",
          json: { text, client_msg_id: uuid() },
        });
        toast(`已直接发送给 ${primaryAgent.title}`, "ok");
        setReplyText("");
      } else if (bridge && bridge.sid === sid) {
        const prefix = primaryAgent?.machineId
          ? `[聚焦任务：${task.title} | Agent: ${primaryAgent.machineId}/${primaryAgent.sessionId}]\n`
          : `[聚焦任务：${task.title}]\n`;
        bridge.sendToMain(`${prefix}${text}`);
        setReplyText("");
      } else {
        await api(`/machines/${enc(mid)}/sessions/${enc(sid)}/messages`, {
          method: "POST",
          json: { text: `[聚焦任务：${task.title}]\n${text}`, client_msg_id: uuid() },
        });
        toast("已发送到当前对话", "ok");
        setReplyText("");
      }
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      setSending(false);
    }
  };

  const effectiveTarget = target === "agent" && canSendDirect ? "agent" : "main";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-page">
      <PanelHeader
        icon="notebook"
        title={task.title}
        subtitle={subtitleParts.join(" · ") || undefined}
        actions={
          <div className="flex items-center gap-1">
            {task.filePath && (
              <IconButton
                icon="file"
                label="查看任务卡原文件"
                onClick={() => openPanel({ kind: "file", mid: machineId || mid, path: task.filePath!, cwd: tasksDir, sid })}
              />
            )}
            {confirmKind ? (
              <>
                <Button
                  size="sm"
                  tone={confirmKind === "delete" ? "danger" : "primary"}
                  disabled={archiving}
                  onClick={() => void (confirmKind === "archive" ? handleArchive() : handleDelete())}
                >
                  {confirmKind === "delete" ? "确认删除" : "确认归档"}
                </Button>
                <Button size="sm" tone="quiet" onClick={() => setConfirmKind(null)}>取消</Button>
              </>
            ) : (
              <>
                {(task.source === "markdown" || task.source === "todo") && (
                  <Button size="sm" tone="secondary" icon="check" disabled={archiving} onClick={() => setConfirmKind("archive")}>
                    完成归档
                  </Button>
                )}
                <IconButton
                  icon={task.source === "agent" ? "x" : "trash"}
                  label={task.source === "agent" ? "从小本本移除（不影响原会话）" : "删除"}
                  disabled={archiving}
                  onClick={() => {
                    if (task.source === "agent") void handleDelete();
                    else setConfirmKind("delete");
                  }}
                />
              </>
            )}
          </div>
        }
        onClose={onClose}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {/* Current status summary */}
        {task.note && (
          <div className="mb-3 rounded-control bg-field px-3 py-2 text-[12.5px] leading-relaxed text-ink">
            {task.note}
          </div>
        )}

        {/* Phase checklist */}
        {task.phases.length > 0 && (
          <section className="mb-4">
            <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold text-ink-2">
              <span>阶段清单</span>
              <span className="tabular-nums text-ink-3">{task.progressDone}/{task.progressTotal}</span>
            </div>
            <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-field">
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{ width: `${Math.round((task.progressDone / Math.max(1, task.progressTotal)) * 100)}%` }}
              />
            </div>
            <ul className="flex flex-col gap-1">
              {task.phases.map((ph) => (
                <li key={ph.lineIndex}>
                  <button
                    type="button"
                    onClick={() => void handleTogglePhase(ph.lineIndex)}
                    className="flex w-full min-w-0 items-start gap-2 rounded-control px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-hover"
                  >
                    <span
                      className={cx(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[5px] border text-[10px]",
                        ph.status === "done"
                          ? "border-green bg-green text-white"
                          : ph.status === "doing"
                            ? "border-accent bg-accent/10 text-accent"
                            : "border-ink-3/50 text-transparent",
                      )}
                    >
                      {ph.status === "done" ? "✓" : ph.status === "doing" ? "•" : ""}
                    </span>
                    <span className={cx("min-w-0 flex-1 leading-snug", ph.status === "done" ? "text-ink-3 line-through" : "text-ink")}>
                      {ph.text}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Bound Agents */}
        {task.agents.length > 0 && (
          <section className="mb-4">
            <div className="mb-1.5 text-[11.5px] font-semibold text-ink-2">关联 Agent</div>
            <ul className="flex flex-col gap-1.5">
              {task.agents.map((a) => (
                <li
                  key={`${a.machineId}/${a.sessionId}`}
                  className="flex items-center gap-2.5 rounded-control border border-line/70 bg-surface px-3 py-2"
                >
                  <StatusMark state={a.state} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-semibold text-ink">{a.title}</span>
                      {a.machineName && (
                        <span className="shrink-0 rounded bg-field px-1.5 py-px text-[10.5px] text-ink-2">
                          {a.machineName}
                        </span>
                      )}
                    </div>
                    {a.activity && <p className="mt-0.5 truncate text-[11.5px] text-ink-3">{a.activity}</p>}
                  </div>
                  {a.machineId && (
                    <Button
                      size="sm"
                      tone="secondary"
                      icon="agent"
                      onClick={() => openAgent(a.machineId, a.sessionId)}
                    >
                      监工
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Filtered Conversation Timeline */}
        <section>
          <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold text-ink-2">
            <span>当前对话相关脉络</span>
            <span className="text-[11px] font-normal text-ink-3 tabular-nums">
              {matchedMessages.length > 0 ? `${matchedMessages.length} 条相关` : "按已加载消息筛选"}
            </span>
          </div>
          {matchedMessages.length === 0 ? (
            <p className="rounded-control bg-field px-3 py-3 text-[12px] text-ink-3">
              当前已加载的对话片段中暂无直接匹配的消息；可在下方直接追问或打开关联 Agent 查看完整进度。
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {matchedMessages.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => m.itemId && bridge?.jumpToItem(m.itemId)}
                    className={cx(
                      "flex w-full flex-col gap-0.5 rounded-control px-3 py-2 text-left transition-colors hover:bg-hover",
                      m.isUser ? "bg-user-bubble/60" : "border border-line/60 bg-surface",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-ink-3">
                      <span className="font-medium text-ink-2">{m.isUser ? "我" : "Persona"}</span>
                      {m.ts && <span className="tabular-nums">{clock(m.ts)}</span>}
                    </div>
                    <p className="line-clamp-3 text-[12.5px] leading-relaxed text-ink">{m.text}</p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Focused quick follow-up composer */}
      <div className="shrink-0 border-t border-line bg-surface p-3">
        {canSendDirect && (
          <div className="mb-2 flex items-center gap-1.5 text-[11.5px]">
            <span className="text-ink-3">发送到：</span>
            <button
              type="button"
              onClick={() => setTarget("main")}
              className={cx(
                "rounded-full px-2.5 py-0.5 font-medium transition-colors",
                effectiveTarget === "main" ? "bg-ink text-surface" : "bg-field text-ink-2 hover:bg-hover",
              )}
            >
              当前对话
            </button>
            <button
              type="button"
              onClick={() => setTarget("agent")}
              className={cx(
                "max-w-[180px] truncate rounded-full px-2.5 py-0.5 font-medium transition-colors",
                effectiveTarget === "agent" ? "bg-accent text-white" : "bg-field text-ink-2 hover:bg-hover",
              )}
              title={primaryAgent?.title}
            >
              直发 · {primaryAgent?.title}
            </button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              effectiveTarget === "agent"
                ? `直接给 ${primaryAgent?.title} 发指令…`
                : `围绕「${task.title}」在当前对话追问或推进…`
            }
            className="min-h-[40px] flex-1 resize-none rounded-control border border-line bg-field px-3 py-2 text-[13px] leading-snug text-ink outline-none focus:border-accent"
          />
          <Button
            tone="primary"
            icon="send"
            disabled={!replyText.trim() || sending}
            onClick={() => void handleSend()}
          >
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}
