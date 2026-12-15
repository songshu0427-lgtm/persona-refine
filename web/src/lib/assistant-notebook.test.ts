import { describe, expect, it } from "vitest";
import {
  buildNotebookTasks,
  createTaskMarkdownTemplate,
  extractReferencedSessionIds,
  extractTodayArtifacts,
  filterMessagesForTask,
  filterTasksForConversation,
  formatTimerCountdown,
  mergeFreshSessions,
  parseTaskMarkdown,
  slugifyTaskName,
  taskProgressRatio,
  toggleTaskMarkdownPhase,
} from "./assistant-notebook";
import type { Interaction, Item, Machine, RouterWatch, Session } from "./types";
import type { Todo } from "./todos";

describe("parseTaskMarkdown", () => {
  it("parses title, status note, checkboxes, and bound agent refs", () => {
    const md = [
      "# 🚀 D13 英文扩跑剩余波次",
      "",
      "- **状态**: V_08/V_09 跑中，等待 V_10 排队",
      "- **Agent**: `arm-devbox/agy-0b34dc97-1111-2222-3333-444455556666`, `mac-local/01a273ce-29c6-70d3-895d-2f621392553c`",
      "",
      "- [x] 完成 V_01–V_07 刷数",
      "- [~] 监控 V_08–V_09",
      "- [ ] 汇总飞书刷数文档",
    ].join("\n");

    const parsed = parseTaskMarkdown("d13-en-tail.md", "/home/u/.persona/assistant/tasks/d13-en-tail.md", md, { mtimeMs: 1000 });
    expect(parsed.title).toBe("D13 英文扩跑剩余波次");
    expect(parsed.note).toContain("V_08/V_09 跑中");
    expect(parsed.progressDone).toBe(1);
    expect(parsed.progressInProgress).toBe(1);
    expect(parsed.progressTotal).toBe(3);
    expect(parsed.phases).toEqual([
      { lineIndex: 5, text: "完成 V_01–V_07 刷数", status: "done" },
      { lineIndex: 6, text: "监控 V_08–V_09", status: "doing" },
      { lineIndex: 7, text: "汇总飞书刷数文档", status: "todo" },
    ]);
    expect(parsed.agentRefs).toEqual([
      { machineId: "arm-devbox", sessionId: "agy-0b34dc97-1111-2222-3333-444455556666" },
      { machineId: "mac-local", sessionId: "01a273ce-29c6-70d3-895d-2f621392553c" },
    ]);
    expect(parsed.toneHint).toBe("attn"); // contains "等待"
    expect(parsed.completed).toBe(false);
  });

  it("ignores checkboxes inside code fences and marks completed when all checked", () => {
    const md = [
      "# 清理飞书 Todo",
      "- **状态**: 已完成全部清理",
      "```md",
      "- [ ] not a real checkbox",
      "```",
      "- [x] 停用定时任务",
      "- [x] 删除 236 条旧待办",
    ].join("\n");
    const parsed = parseTaskMarkdown("clean-todos.md", "/x/clean-todos.md", md);
    expect(parsed.progressTotal).toBe(2);
    expect(parsed.progressDone).toBe(2);
    expect(parsed.completed).toBe(true);
    expect(parsed.toneHint).toBe("done");
  });

  it("toggles phase checkboxes in place without disturbing surrounding lines", () => {
    const md = "# Demo\n- [ ] 第一步\n- [~] 第二步\n- [x] 第三步\n";
    expect(toggleTaskMarkdownPhase(md, 1)).toBe("# Demo\n- [x] 第一步\n- [~] 第二步\n- [x] 第三步\n");
    expect(toggleTaskMarkdownPhase(md, 2)).toBe("# Demo\n- [ ] 第一步\n- [x] 第二步\n- [x] 第三步\n");
    expect(toggleTaskMarkdownPhase(md, 3)).toBe("# Demo\n- [ ] 第一步\n- [~] 第二步\n- [ ] 第三步\n");
  });
});

describe("buildNotebookTasks", () => {
  const now = Date.parse("2026-12-14T18:00:00Z");
  const machines: Machine[] = [
    { id: "arm-devbox", name: "ARM DevBox · Neeko", online: true } as Machine,
    { id: "mac-local", name: "Mac · Studio", online: true } as Machine,
  ];
  const makeSession = (overrides: Partial<Session>): Session => ({
    machine_id: "arm-devbox",
    session_id: "s1",
    title: "Session 1",
    status: "working",
    updated_at: "2026-12-14T17:58:00Z",
    ...overrides,
  } as Session);

  it("deduplicates bound agents and sorts attn > active > idle", () => {
    const md = parseTaskMarkdown(
      "webparser.md",
      "/tasks/webparser.md",
      "# WebParser 改造\n- **状态**: 正在跑回归\n- **Agent**: `arm-devbox/agy-11111111-1111-1111-1111-111111111111`\n- [x] 改代码\n- [~] 跑测试\n",
      { mtimeMs: now - 60_000 },
    );
    const sessions: Session[] = [
      makeSession({ session_id: "main-sid", assistant: true, title: "Persona" }),
      makeSession({ session_id: "agy-11111111-1111-1111-1111-111111111111", title: "WebParser Worker", status: "working", activity: "运行 vitest" }),
      makeSession({ machine_id: "mac-local", session_id: "s-attn", title: "Need Approval", status: "blocked", activity: "等待确认" }),
      makeSession({ machine_id: "mac-local", session_id: "s-idle-recent", title: "Recent Done", status: "done", updated_at: "2026-12-14T16:30:00Z" }),
      makeSession({ machine_id: "mac-local", session_id: "s-idle-old", title: "Old Done", status: "done", updated_at: "2026-12-13T10:00:00Z" }),
    ];
    const interactions: Interaction[] = [
      { id: "ix1", machine_id: "mac-local", session_id: "s-attn", kind: "permission", created_at: "2026-12-14T17:59:00Z" } as Interaction,
    ];
    const todos: Todo[] = [
      { id: "t-open", title: "独立待办", created_at: "2026-12-14T12:00:00Z", updated_at: "2026-12-14T12:00:00Z" } as Todo,
      { id: "t-done", title: "已完成待办", done_at: "2026-12-14T11:00:00Z", created_at: "2026-12-14T10:00:00Z", updated_at: "2026-12-14T11:00:00Z" } as Todo,
    ];

    const list = buildNotebookTasks({ markdownTasks: [md], todos, sessions, interactions, machines, mainSid: "main-sid", now });
    expect(list.map((t) => t.id)).toEqual([
      "agent:mac-local/s-attn",
      "md:webparser",
      "agent:mac-local/s-idle-recent",
      "todo:t-open",
    ]);
    expect(list[0].tone).toBe("attn");
    expect(list[1].tone).toBe("active");
    expect(list[1].agents[0].machineName).toBe("ARM DevBox");

    // Dismissing an idle or working agent hides it unless it has a pending ask card
    const dismissed = new Map<string, number>([
      ["mac-local/s-idle-recent", now],
      ["mac-local/s-attn", now],
    ]);
    const filtered = buildNotebookTasks({
      markdownTasks: [md], todos, sessions, interactions, machines, mainSid: "main-sid", dismissedAgents: dismissed, now,
    });
    expect(filtered.map((t) => t.id)).toEqual([
      "agent:mac-local/s-attn",
      "md:webparser",
      "todo:t-open",
    ]);
  });
});

describe("extractTodayArtifacts & filterMessagesForTask", () => {
  it("extracts deduplicated local file paths from today's replies and filters noise", () => {
    const now = new Date("2026-12-14T18:00:00+08:00");
    const items: Item[] = [
      { id: "1", seq: 1, role: "assistant", kind: "text", ts: "2026-12-13T10:00:00+08:00", text: "昨天的报告 `/tmp/yesterday.md`" },
      { id: "2", seq: 2, role: "assistant", kind: "text", ts: "2026-12-14T15:00:00+08:00", text: "已生成 `~/reports/d13-summary.md` 和 `/data00/out/metrics.csv`，忽略 `/home/u/.persona/web/index.html` 和 `/api/v1/todos.json`。" },
      { id: "3", seq: 3, role: "assistant", kind: "text", ts: "2026-12-14T17:00:00+08:00", text: "更新了 `~/reports/d13-summary.md`" },
    ];
    const arts = extractTodayArtifacts(items, now);
    expect(arts.map((a) => a.path)).toEqual(["~/reports/d13-summary.md", "/data00/out/metrics.csv"]);
    expect(arts[0].itemId).toBe("3");
  });

  it("matches task-relevant messages by agent id and keywords", () => {
    const task = buildNotebookTasks({
      markdownTasks: [
        parseTaskMarkdown("d13-wp.md", "/tasks/d13-wp.md", "# D13 WebParser 刷数\n- **Agent**: `arm-devbox/agy-abcdef12-0000-0000-0000-000000000000`\n"),
      ],
      todos: [],
      sessions: [],
      interactions: [],
      machines: [],
    })[0];
    const items: Item[] = [
      { id: "m1", seq: 1, role: "user", kind: "text", text: "今天午饭吃什么" },
      { id: "m2", seq: 2, role: "assistant", kind: "text", text: "已通过 agy-abcdef12 推进刷数" },
      { id: "m3", seq: 3, role: "assistant", kind: "text", text: "D13 WebParser 英文波次已跑完 80%" },
    ];
    const hits = filterMessagesForTask(task, items);
    expect(hits.map((h) => h.itemId)).toEqual(["m2", "m3"]);
  });
});

describe("helpers", () => {
  it("computes ring ratios, slugs, templates, and timer countdowns", () => {
    expect(taskProgressRatio(0, 1, 4, "active")).toBeGreaterThanOrEqual(0.22);
    expect(taskProgressRatio(4, 0, 4, "done")).toBe(1);
    expect(slugifyTaskName("D13 WebParser Sync")).toBe("d13-webparser-sync.md");
    expect(slugifyTaskName("中文任务", Date.parse("2026-12-14T10:20:30Z"))).toMatch(/^task-\d{4}-\d{6}\.md$/);
    expect(createTaskMarkdownTemplate("测试任务", "刚启动")).toContain("# 测试任务");
    expect(createTaskMarkdownTemplate("专题任务", "", [], "agy-conv-2")).toContain("- **对话**: `agy-conv-2`");
    expect(formatTimerCountdown(1000 + 15 * 60_000, 1000)).toBe("15 分钟后");
  });

  it("filters tasks belonging to a specific Persona conversation via tag or mentioned agent id", () => {
    const md1 = parseTaskMarkdown("t1.md", "/tasks/t1.md", "# 迁移专题\n- **对话**: `conv-mig`\n");
    const md2 = parseTaskMarkdown("t2.md", "/tasks/t2.md", "# 主线任务\n- **对话**: `conv-main`\n");
    const tasks = buildNotebookTasks({
      markdownTasks: [md1, md2],
      todos: [],
      sessions: [
        { machine_id: "arm-devbox", session_id: "agy-79442fbc-21ea-46b0-a533-1467d621e775", title: "ARM 落库", status: "blocked" } as Session,
        { machine_id: "mac-local", session_id: "agy-99999999-0000-0000-0000-000000000000", title: "其他任务", status: "working" } as Session,
      ],
      interactions: [],
      machines: [],
    });
    const items: Item[] = [
      { id: "1", seq: 1, role: "assistant", kind: "text", text: "已在 ARM 启动 agy-79442fbc 落库" },
    ];
    const scoped = filterTasksForConversation(tasks, "conv-mig", items);
    expect(scoped.map((t) => t.id)).toEqual([
      "agent:arm-devbox/agy-79442fbc-21ea-46b0-a533-1467d621e775",
      "md:t1",
    ]);

    // Remembered agent IDs survive pagination/reload even when items[] no longer contain that turn
    const remembered = filterTasksForConversation(tasks, "conv-mig", [], {
      knownAgentIds: new Set(["agy-79442fbc-21ea-46b0-a533-1467d621e775"]),
    });
    expect(remembered.map((t) => t.id)).toEqual([
      "agent:arm-devbox/agy-79442fbc-21ea-46b0-a533-1467d621e775",
      "md:t1",
    ]);
  });

  it("prefers fresh sessionSummaries over stale cached sessionsMap rows", () => {
    const staleDetail = {
      machine_id: "arm-devbox",
      session_id: "agy-0b34dc97-377e-4bfc-9645-08a31e1fc636",
      title: "WebParser 算子源码审查与优化",
      status: "done",
      state: "idle",
      rev: 2500,
      updated_at: "2026-12-15T09:00:00Z",
      last_text: "T3 全部 20/20 目录清理成功",
    } as Session;
    const liveSummary = {
      machine_id: "arm-devbox",
      session_id: "agy-0b34dc97-377e-4bfc-9645-08a31e1fc636",
      title: "WebParser 算子源码审查与优化",
      status: "working",
      state: "working",
      waiting: false,
      rev: 2583,
      updated_at: "2026-12-15T11:56:19Z",
      last_text: "正在通过分批 hdfs dfs -du -s 实测 haruna 与 harunawl",
    } as Session;

    const merged = mergeFreshSessions([staleDetail], [liveSummary]);
    expect(merged).toHaveLength(1);
    expect(merged[0].status).toBe("working");
    expect(merged[0].state).toBe("working");
    expect(merged[0].last_text).toContain("haruna");

    // When cached open-chat detail has a strictly higher rev, keep detail
    const newerDetail = { ...staleDetail, rev: 2600, state: "working", status: "working", last_text: "最新详情" } as Session;
    const keptNewer = mergeFreshSessions([newerDetail], [liveSummary]);
    expect(keptNewer[0].last_text).toBe("最新详情");
  });

  it("ignores agents_list tool_result dumps while capturing targeted agent_send tool_use calls", () => {
    const sessions: Session[] = [
      { machine_id: "arm-devbox", session_id: "agy-0b34dc97-377e-4bfc-9645-08a31e1fc636", title: "WebParser", status: "working" } as Session,
      { machine_id: "arm-devbox", session_id: "01a25987-bcd6-7170-9dda-aafae2961352", title: "D13 Dashboard", status: "idle" } as Session,
    ];
    const items: Item[] = [
      {
        id: "1",
        seq: 1,
        role: "assistant",
        kind: "tool_use",
        tool_input: { ToolName: "agents_list", Arguments: { machine: "arm-devbox", state: "all" } },
      },
      {
        id: "2",
        seq: 2,
        role: "user",
        kind: "tool_result",
        text: "1: D13 Dashboard (01a25987-bcd6-7170-9dda-aafae2961352)\n2: WebParser (agy-0b34dc97-377e-4bfc-9645-08a31e1fc636)",
      },
      {
        id: "3",
        seq: 3,
        role: "assistant",
        kind: "tool_use",
        tool_input: { ToolName: "agent_send", Arguments: { machine: "arm-devbox", session_id: "agy-0b34dc97-377e-4bfc-9645-08a31e1fc636", text: "盘点 haruna" } },
      },
      {
        id: "4",
        seq: 4,
        role: "user",
        kind: "text",
        text: "<persona-context>其他 Agent: 01a25987-bcd6-7170-9dda-aafae2961352</persona-context>\n华北和wl的都可以看看",
      },
    ];
    expect(extractReferencedSessionIds(items, sessions)).toEqual(["agy-0b34dc97-377e-4bfc-9645-08a31e1fc636"]);
  });

  it("synthesizes and top-ranks actively watched Agents even when off-page or previously dismissed", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const watch: RouterWatch = {
      conversation_id: "conv-wp",
      machine_id: "arm-devbox",
      machine_name: "ARM DevBox · Neeko",
      session_id: "agy-offpage-0000-0000-0000-000000000001",
      label: "华北缓存盘点 Agent",
      note: "只读盘点 haruna 与 harunawl",
      dispatched_at: "2026-12-15T11:50:00Z",
      last_progress_at: "2026-12-15T11:58:00Z",
      saw_working: true,
    };
    const tasks = buildNotebookTasks({
      markdownTasks: [],
      todos: [],
      sessions: [
        { machine_id: "arm-devbox", session_id: "agy-other-working", title: "其他在跑", status: "working", state: "working", updated_at: "2026-12-15T11:59:00Z" } as Session,
      ],
      interactions: [],
      machines: [{ id: "arm-devbox", name: "ARM DevBox · Neeko", online: true }],
      watchedAgents: [watch],
      now,
    });
    expect(tasks[0].id).toBe("agent:arm-devbox/agy-offpage-0000-0000-0000-000000000001");
    expect(tasks[0].tone).toBe("active");
    expect(tasks[0].title).toBe("华北缓存盘点 Agent");
    expect(tasks[0].note).toBe("只读盘点 haruna 与 harunawl");
  });
});
