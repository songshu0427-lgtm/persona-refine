// @vitest-environment jsdom
// The Agents block's grouping (#2812) against the store: By to-do waits for the first GET /todos instead of drawing every
// agent under No to-do and moving it, and a hub without todos hides To-dos and shows By machine while keeping the choice.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// jsdom has no matchMedia (the sidebar's modules read it when they load) and no ResizeObserver (its highlight)
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
});
import { t } from "../i18n";
import { filterAgentList, resetAgentListFilters } from "../lib/agent-list-filters";
import { onOpenNewAgent, type NewAgentPreset } from "../lib/new-agent";
import { refresh, reset } from "../lib/store";
import { setSideFold } from "../lib/side-fold";
import type { Todo } from "../lib/todos";
import type { Machine, Session } from "../lib/types";
import { Icon, type IconName } from "../ui/icons";
import { Sidebar } from "./Sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor() {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  push(msg: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const mac: Machine = { id: "mac", name: "工作电脑", online: true };
const agent: Session = { machine_id: "mac", session_id: "s1", title: "改发布脚本", cwd: "/code/weather", status: "working", state: "working" };
const todo: Todo = { id: "td1", title: "天气 App 发 1.3 版", created_at: "2026-11-05T00:00:00Z", updated_at: "2026-11-05T00:00:00Z", agents: [{ machine_id: "mac", session_id: "s1", linked_at: "2026-11-05T00:00:00Z" }] };

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
/** fetch for a hub with `mac` and its one agent; GET /todos answers with `todos`. */
const hub = (todos: () => Promise<Response>) =>
  vi.fn((url: string) => {
    if (url.endsWith("/api/v1/todos")) return todos();
    if (url.endsWith("/api/v1/sessions")) return json({ sessions: [agent] });
    if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
    return json({});
  });

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const grouping = () => host.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Agent 分组"]');
// the Agents block's body: the segments, the quick filter and the groups (the personal agents' Loading... is elsewhere)
const agentsBlock = () => host.querySelector<HTMLElement>("[data-sidebar-agents]")!;
const render = async () => {
  act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
  await flush();
};

beforeEach(() => {
  localStorage.clear();
  reset();
  resetAgentListFilters();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  history.replaceState(null, "", "/");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  reset();
  resetAgentListFilters();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("persistent 2-tab grouping (状态 | 仓库) and dispatched tasks", () => {
  it("defaults to merged repo grouping without the redundant 状态|仓库 bar, flattens status filters with repo hints, and renders 其他 for empty cwd", async () => {
    const workingChat: Session = { ...agent, session_id: "s-work", title: "改发布脚本", cwd: "/code/weather", status: "working", state: "working" };
    const unreadChat: Session = { machine_id: "mac", session_id: "s-unread", title: "已完成未看", cwd: "/code/business-meta", status: "idle", state: "unread" };
    const blankCwdChat: Session = { machine_id: "mac", session_id: "s-blank", title: "无目录会话", cwd: "", status: "idle", state: "idle" };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [workingChat, unreadChat, blankCwdChat] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    await refresh();
    await render();
    expect(grouping()).toBeNull();
    const allText = agentsBlock().textContent ?? "";
    expect(allText).toContain("weather");
    expect(allText).toContain("business-meta");
    expect(allText).toContain("其他");
    expect(allText.indexOf("weather")).toBeLessThan(allText.indexOf("其他"));
    // Primary big tabs separate 主对话 from Agents; inside Agents only 项目 | 最近 stay in the sub-bar.
    const primaryTabs = [...agentsBlock().querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-primary-tabs"] [role="tab"]')];
    expect(primaryTabs.map((b) => b.textContent)).toEqual(["主对话", "Agents"]);
    const filterBar = agentsBlock().querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${t("sidebar.quick_filters")}"]`)!;
    const pills = [...filterBar.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(pills.map((b) => b.textContent)).toEqual(["项目", "最近"]);
  });

  it("shows ALL sessions in expanded mini-groups (进行中 / 完成未看 / 最近) under the 最近 pill without 40-row or 8-row caps", async () => {
    const workingOld: Session = { machine_id: "mac", session_id: "s-work-old", title: "昨天开始的工作中会话", cwd: "/code/alpha", status: "working", state: "working", updated_at: "2026-12-04T10:00:00Z" };
    const unreadChat: Session = { machine_id: "mac", session_id: "s-unread", title: "完成未看会话", cwd: "/code/alpha", status: "idle", state: "unread", updated_at: "2026-12-05T08:00:00Z" };
    const liveChat: Session = { machine_id: "mac", session_id: "s-live", title: "最新已读会话", cwd: "/code/alpha", status: "idle", state: "idle", updated_at: "2026-12-05T10:00:00Z" };
    const offlineChats: Session[] = Array.from({ length: 45 }, (_, i) => ({
      machine_id: "mac",
      session_id: `s-off-${i}`,
      title: `历史会话-${i}`,
      cwd: "/code/beta",
      status: "offline",
      state: "offline",
      updated_at: new Date(Date.UTC(2026, 11, 5, 9, 0, 0) - i * 60_000).toISOString(),
    }));
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [liveChat, unreadChat, workingOld, ...offlineChats] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    await refresh();
    await render();
    const filterBar = agentsBlock().querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${t("sidebar.quick_filters")}"]`)!;
    const pills = [...filterBar.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(pills.map((b) => b.textContent)).toEqual(["项目", "最近"]);
    act(() => pills[1]!.click());
    await flush();
    expect(localStorage.getItem("persona.agentFilter")).toBe("recent");
    const box = agentsBlock().querySelector<HTMLElement>("[data-testid=agent-recent-groups]");
    expect(box).not.toBeNull();
    // Fold-all stays available because 最近 renders collapsible mini-groups, and 完成未看 exposes compact mark-all-seen.
    expect(host.querySelector("[data-sidebar-agents-controls] [data-testid=agents-fold-all]")).not.toBeNull();
    expect(box!.querySelector('button[aria-label="全部标为已看"]')).not.toBeNull();
    const text = box!.textContent ?? "";
    expect(text).toContain("进行中");
    expect(text).toContain("完成未看");
    expect(text).toContain("最近");
    expect(text.indexOf("昨天开始的工作中会话")).toBeLessThan(text.indexOf("完成未看会话"));
    expect(text.indexOf("完成未看会话")).toBeLessThan(text.indexOf("最新已读会话"));
    const links = [...box!.querySelectorAll("a")];
    expect(links).toHaveLength(48);
    expect(links[0]!.textContent).toContain("昨天开始的工作中会话");
    expect(links[1]!.textContent).toContain("完成未看会话");
    expect(links[2]!.textContent).toContain("最新已读会话");
    expect(links[47]!.textContent).toContain("历史会话-44");
    expect(text).not.toContain("再显示");
    // Clicking 项目 returns to repo folders.
    act(() => pills[0]!.click());
    await flush();
    expect(localStorage.getItem("persona.agentFilter")).toBe("all");
    expect(agentsBlock().querySelector("[data-testid=agent-recent-groups]")).toBeNull();
    expect(agentsBlock().textContent).toContain("alpha");
  });

  it("splits 主对话 and Agents into two primary big tabs while keeping 项目 | 最近 as sub-tabs inside Agents", async () => {
    const idleChat: Session = { machine_id: "mac", session_id: "s-idle", title: "空闲会话", cwd: "/code/alpha", status: "idle", state: "idle", updated_at: "2026-12-05T10:00:00Z" };
    const mainConv: Session = { machine_id: "hub", session_id: "main", title: "Persona", cwd: "/", status: "idle", state: "idle", assistant: true };
    const dirConv: Session = { machine_id: "hub", session_id: "c-dir", title: "周报方向", cwd: "/", status: "idle", state: "idle", assistant: true };
    const sideConv: Session = { machine_id: "hub", session_id: "c-chat", title: "临时讨论", cwd: "/", status: "idle", state: "idle", assistant: true };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [idleChat] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      if (url.endsWith("/api/v1/assistant")) return json({ machine_id: "hub", main: "main", leaders: ["c-dir"], conversations: [mainConv, dirConv, sideConv] });
      return json({});
    }));
    await refresh();
    await render();
    const primaryTabs = () => [...agentsBlock().querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-primary-tabs"] [role="tab"]')];
    expect(primaryTabs().map((b) => b.textContent)).toEqual(["主对话", "Agents"]);
    expect(primaryTabs()[0]!.getAttribute("aria-selected")).toBe("false");
    expect(primaryTabs()[1]!.getAttribute("aria-selected")).toBe("true");
    // Agents sub-bar has ONLY 项目 | 最近
    const filterBar = agentsBlock().querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${t("sidebar.quick_filters")}"]`)!;
    const pills = [...filterBar.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(pills.map((b) => b.textContent)).toEqual(["项目", "最近"]);
    // Switch to 最近, then 主对话, then back to Agents -> remembers 最近!
    act(() => pills[1]!.click());
    await flush();
    expect(agentsBlock().querySelector("[data-testid=agent-recent-groups]")).not.toBeNull();
    act(() => primaryTabs()[0]!.click());
    await flush();
    expect(localStorage.getItem("persona.agentFilter")).toBe("main");
    expect(primaryTabs()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(agentsBlock().querySelector(`[role="radiogroup"][aria-label="${t("sidebar.quick_filters")}"]`)).toBeNull();
    const panel = agentsBlock().querySelector<HTMLElement>('[data-testid="agent-main-chats"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain("新对话");
    expect(panel!.textContent).toContain("主对话");
    expect(panel!.textContent).toContain("周报方向");
    expect(panel!.textContent).toContain("临时讨论");
    expect(panel!.textContent).toContain("全部 Persona 对话");
    // Switching back to Agents big tab restores 最近 sub-tab cleanly
    act(() => primaryTabs()[1]!.click());
    await flush();
    expect(localStorage.getItem("persona.agentFilter")).toBe("recent");
    expect(agentsBlock().querySelector("[data-testid=agent-recent-groups]")).not.toBeNull();
  });

  it("never auto-scrolls on clicks inside the sidebar, while gently revealing off-screen rows on external navigation", async () => {
    const s1: Session = { machine_id: "mac", session_id: "s1", title: "会话一", cwd: "/code/alpha", status: "idle", state: "idle", updated_at: "2026-12-05T10:00:00Z" };
    const s2: Session = { machine_id: "mac", session_id: "s2", title: "会话二", cwd: "/code/alpha", status: "idle", state: "idle", updated_at: "2026-12-05T09:50:00Z" };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [s1, s2] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    await refresh();
    act(() => root.render(<Sidebar route={{ name: "session", mid: "mac", sid: "s1" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const scroller = host.querySelector<HTMLElement>("[data-sidebar-rows]")!;
    const link2 = [...scroller.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.includes("会话二"))!;
    const scrollIntoView = vi.fn();
    link2.scrollIntoView = scrollIntoView;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 200, left: 0, right: 240, width: 240, height: 200, x: 0, y: 0, toJSON() {} } as DOMRect);
    vi.spyOn(link2, "getBoundingClientRect").mockReturnValue({ top: 320, bottom: 350, left: 0, right: 240, width: 240, height: 30, x: 0, y: 320, toJSON() {} } as DOMRect);

    // Clicking inside the sidebar MUST NOT call scrollIntoView / jump scrollTop
    scroller.scrollTop = 120;
    act(() => {
      link2.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    act(() => root.render(<Sidebar route={{ name: "session", mid: "mac", sid: "s2" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(120);

    // External navigation (after >1s without sidebar pointer interaction) gently reveals an off-screen row
    const link1 = [...scroller.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.includes("会话一"))!;
    const scrollIntoView1 = vi.fn();
    link1.scrollIntoView = scrollIntoView1;
    vi.spyOn(link1, "getBoundingClientRect").mockReturnValue({ top: -60, bottom: -30, left: 0, right: 240, width: 240, height: 30, x: 0, y: -60, toJSON() {} } as DOMRect);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
    act(() => root.render(<Sidebar route={{ name: "session", mid: "mac", sid: "s1" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(scrollIntoView1).toHaveBeenCalledWith({ block: "nearest" });
    nowSpy.mockRestore();
  });

  it("auto-migrates legacy saved state grouping to merged 项目 (repo) view once", async () => {
    localStorage.setItem("persona.agentGrouping", "state");
    vi.stubGlobal("fetch", hub(() => json({ todos: [] })));
    await refresh();
    await render();
    expect(localStorage.getItem("persona.agentGrouping")).toBe("repo");
    expect(localStorage.getItem("persona.agentGrouping.v2")).toBe("1");
    expect(agentsBlock().textContent).toContain("weather");
  });

  it("shows supervised/worktree dispatched tasks in 派出任务 with 派出 badge when By status is chosen", async () => {
    localStorage.setItem("persona.agentGrouping.v2", "1");
    localStorage.setItem("persona.agentGrouping", "state");
    const dispatchedWorker: Session = {
      machine_id: "mac",
      session_id: "s-dispatched",
      title: "修复 Persona 的 Codex 实例问题",
      cwd: "/Users/demo/.herdr/worktrees/persona/task-todo-39102cb2935e49da",
      status: "idle",
      state: "idle",
      started_by_persona: false,
      updated_at: "2026-11-22T09:10:00Z",
    };
    const manualChat: Session = {
      machine_id: "mac",
      session_id: "s-manual",
      title: "本地日常调试会话",
      cwd: "/Users/demo/code/weather",
      status: "idle",
      state: "idle",
      updated_at: "2026-11-22T09:05:00Z",
    };
    const supervisedTodo: Todo = {
      ...todo,
      id: "todo_39102cb2935e49da",
      supervision: { mode: "auto" } as never,
      agents: [{ machine_id: "mac", session_id: "s-dispatched", linked_at: "2026-11-22T09:00:00Z" }],
    };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [supervisedTodo] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [agent, dispatchedWorker, manualChat] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    await refresh();
    await render();
    expect(grouping()).toBeNull();
    expect(agentsBlock().textContent).toContain("进行中");
    expect(agentsBlock().textContent).toContain("派出任务");
    expect(agentsBlock().textContent).toContain("修复 Persona 的 Codex 实例问题");
    expect(agentsBlock().textContent).toContain("最近");
    expect(agentsBlock().textContent!.indexOf("最近")).toBeLessThan(agentsBlock().textContent!.indexOf("派出任务"));
    expect(agentsBlock().textContent).toContain("本地日常调试会话");
    expect(agentsBlock().querySelector('[data-persona-dispatched]')?.textContent).toBe("派出");
  });

  it.each([false, true])("expands status children once with side folding %s and preserves manual collapse", async (foldSides) => {
    const parent: Session = { ...agent, session_id: "parent", title: "Parent chat", children: { total: 2, working: 1, sides: 1, sides_working: 1 } };
    const side: Session = { ...agent, session_id: "side", title: "Side chat", folded_as: "side", folded_under: "parent", parent_agent_id: "parent" };
    const child: Session = { ...agent, session_id: "child", title: "Child agent", state: "idle", status: "idle", is_subagent: true, folded_under: "parent" };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [parent, side, child] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    await refresh();
    setSideFold(foldSides);
    await render();
    const block = agentsBlock().querySelector('[data-sidebar-session="mac/parent"]')!;
    expect(block).not.toBeNull();
    for (const title of ["Side chat", "Child agent"]) {
      const links = [...agentsBlock().querySelectorAll("a")].filter((a) => a.textContent?.includes(title));
      expect(links).toHaveLength(1);
      expect(block.contains(links[0])).toBe(true);
      expect(links[0].closest("[inert]")).toBeNull();
    }
    const toggle = block.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("migrates legacy machine/space preferences to 仓库", async () => {
    localStorage.setItem("persona.agentGrouping", "machine");
    vi.stubGlobal("fetch", hub(() => json({ todos: [todo] })));
    await refresh();
    await render();
    expect(grouping()).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Agent 列表选项"]')!.click());
    const repoItem = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "按仓库")!;
    expect(repoItem.getAttribute("aria-checked")).toBe("true");
    expect(agentsBlock().textContent).not.toContain("加载中…");
  });

  it("仓库 view merges Claude Desktop + Codex App project history, expands side sessions, flattens single workspaces, and opens native New Agent with project preset", async () => {
    localStorage.setItem("persona.agentGrouping", "repo");
    const devbox: Machine = { id: "devbox", name: "ARM DevBox", online: true };
    const parent: Session = {
      machine_id: "mac",
      session_id: "p-main",
      title: "meta-rsi (test)",
      cwd: "/Users/demo/code/business-meta/notes",
      repo_root: "/Users/demo/code/business-meta",
      worktree: "/Users/demo/code/business-meta",
      branch: "feat/batch-sites-n20-v20261121",
      space_kind: "claude_desktop",
      space_id: "codex-project:/Users/demo/code/business-meta",
      status: "idle",
      state: "idle",
      updated_at: "2026-11-22T08:00:00Z",
    };
    const worktreeSession: Session = {
      machine_id: "mac",
      session_id: "p-wt",
      title: "worktree 里跑的对话",
      cwd: "/Users/demo/code/business-meta/.claude/worktrees/exp-wt",
      repo_root: "/Users/demo/code/business-meta",
      worktree: "/Users/demo/code/business-meta/.claude/worktrees/exp-wt",
      branch: "exp-wt",
      space_kind: "claude_desktop",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-22T07:30:00Z",
    };
    const sideLive: Session = {
      machine_id: "mac",
      session_id: "p-side-1",
      title: "英文rsi",
      cwd: "/Users/demo/code/business-meta",
      space_kind: "claude_desktop",
      space_id: "codex-project:/Users/demo/code/business-meta",
      folded_under: "p-main",
      folded_as: "side",
      status: "idle",
      state: "idle",
      updated_at: "2026-11-22T08:10:00Z",
    };
    const nestedSubdirOffline: Session = {
      machine_id: "mac",
      session_id: "p-sub",
      title: "结构化解析新事项",
      cwd: "/Users/demo/code/business-meta/exp/subrepo",
      repo_root: "/Users/demo/code/business-meta/exp/subrepo",
      space_kind: "claude_desktop",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-21T08:00:00Z",
    };
    const codexThread: Session = {
      machine_id: "mac",
      session_id: "p-codex",
      title: "Codex 同项目分析",
      cwd: "/Users/demo/code/business-meta",
      space_kind: "codex_app",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-21T12:00:00Z",
    };
    const smokeManual: Session = {
      machine_id: "devbox",
      session_id: "s-smoke",
      title: "执行测试",
      cwd: "/home/demo/agent-smoke",
      space_kind: "herdr",
      space_id: "ws-smoke",
      space_name: "agent-smoke",
      started_by_persona: true,
      status: "idle",
      state: "idle",
      updated_at: "2026-11-22T09:00:00Z",
    };
    const openedPresets: NewAgentPreset[] = [];
    const offPreset = onOpenNewAgent((p) => openedPresets.push(p));
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const path = new URL(url, "http://hub").pathname;
      if (path === "/api/v1/todos") return json({ todos: [] });
      if (path === "/api/v1/machines") return json({ machines: [mac, devbox] });
      if (path === "/api/v1/sessions") return json({ sessions: [parent, sideLive, worktreeSession, nestedSubdirOffline, codexThread, smokeManual], total: 6, has_more: false, revision: "r1" });
      if (path === "/api/v1/workspaces") return json({
        workspaces: [{ machine_id: "devbox", source: "herdr", workspace_id: "ws-smoke", title: "agent-smoke", cwd: "/home/demo/agent-smoke", branch: "main", available: true }],
      });
      return json({});
    }));
    await refresh();
    await render();
    await flush();

    // 1. Offline desktop sessions + nested subdirectory + worktree session + side session are all shown flat inside `business-meta` with NO git branch/worktree tree
    const text = agentsBlock().textContent ?? "";
    expect(text).toContain("business-meta");
    expect(text).toContain("meta-rsi (test)");
    expect(text).toContain("英文rsi");
    expect(text).toContain("worktree 里跑的对话");
    expect(text).toContain("Codex 同项目分析");
    expect(text).toContain("结构化解析新事项");
    expect(text).not.toContain("feat/batch-sites-n20-v20261121");
    expect(text).not.toContain("个智能体");
    expect(text).not.toContain("最近（未运行）");

    // 2. Single same-named catalog workspace (`agent-smoke`) renders no duplicate nested header and no `派出` badge
    expect(agentsBlock().querySelector('[data-persona-dispatched]')).toBeNull();
    const smokeButtons = [...agentsBlock().querySelectorAll("button")].filter((b) => b.getAttribute("aria-expanded") !== null && b.textContent?.includes("agent-smoke"));
    expect(smokeButtons).toHaveLength(1);
    // Session count sits inside the toggle button (full-row clickable hit target) and hidden `+` uses pointer-events-none until hovered
    expect(smokeButtons[0]!.textContent).toContain("1");

    // 3. Clicking `+` on `business-meta` opens New Agent pre-filled with mac + project cwd + claude-desktop launcher
    const addBusinessMeta = agentsBlock().querySelector<HTMLButtonElement>('button[aria-label="新建 Agent · business-meta"]');
    expect(addBusinessMeta).not.toBeNull();
    expect(addBusinessMeta!.parentElement?.className).toContain("pointer-events-none");
    act(() => addBusinessMeta!.click());
    expect(openedPresets).toEqual([{ machineId: "mac", cwd: "/Users/demo/code/business-meta", launcher: "claude-desktop" }]);
    offPreset();
  });

  it("aligns By repo on Mac with Codex App + Claude Desktop + Persona-created chats while excluding bare-home and ~/.persona/scratch sessions", async () => {
    localStorage.setItem("persona.agentGrouping", "repo");
    const mac: Machine = { id: "mac", name: "Mac", online: true, home: "/Users/demo" };
    const devbox: Machine = { id: "devbox", name: "ARM DevBox", online: true, home: "/home/demo", home_real: "/data00/home/demo" };
    const homeTask: Session = {
      machine_id: "mac",
      session_id: "s-home-migrate",
      title: "收窄迁移范围至应用可见会话",
      cwd: "/Users/demo",
      space_kind: "herdr",
      workspace_id: "w8",
      space_id: "w8",
      space_name: "demo",
      started_by_persona: true,
      status: "idle",
      state: "idle",
      updated_at: "2026-11-23T02:20:00Z",
    };
    const symlinkHomeTask: Session = {
      machine_id: "devbox",
      session_id: "s-symlink-home",
      title: "修复远程主页直起会话",
      cwd: "/data00/home/demo",
      started_by_persona: true,
      status: "offline",
      state: "offline",
      updated_at: "2026-11-23T02:25:00Z",
    };
    const personaScratchTask: Session = {
      machine_id: "mac",
      session_id: "s-persona-scratch",
      title: "默认隐藏临时目录调研",
      cwd: "/Users/demo/.persona/scratch/todo_scratch",
      started_by_persona: true,
      status: "working",
      state: "working",
      updated_at: "2026-11-23T02:30:00Z",
    };
    const codexNewChat: Session = {
      machine_id: "mac",
      session_id: "s-new-chat-1",
      title: "论文写作启动",
      cwd: "/Users/demo/work/chats/2026-09-16/new-chat-1",
      space_kind: "codex_app",
      space_id: "codex-project:/Users/demo/work/chats/2026-09-16/new-chat-1",
      space_name: "new-chat-1",
      space_index: 1,
      status: "offline",
      state: "offline",
      updated_at: "2026-11-22T15:00:00Z",
    };
    const personaTodoOffline: Session = {
      machine_id: "mac",
      session_id: "s-persona-todo",
      title: "补充项目任务结论",
      cwd: "/Users/demo/work/chats/2026-09-16/new-chat-1",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-22T16:00:00Z",
    };
    const codexTmpProbe: Session = {
      machine_id: "mac",
      session_id: "s-tmp-probe",
      title: "临时探测脚本",
      cwd: "/private/tmp/probe-run",
      space_kind: "codex_app",
      space_id: "codex-project:/private/tmp/probe-run",
      space_name: "probe-run",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-22T17:00:00Z",
    };
    const randomOfflineCli: Session = {
      machine_id: "mac",
      session_id: "s-random-cli",
      title: "随手终端历史",
      cwd: "/Users/demo/misc-scratch",
      status: "offline",
      state: "offline",
      updated_at: "2026-11-22T18:00:00Z",
    };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const path = new URL(url, "http://hub").pathname;
      if (path === "/api/v1/todos") {
        return json({
          todos: [
            { id: "todo_1", title: "测试任务", status: "done", origin: "conv1", agents: [{ machine_id: "mac", session_id: "s-persona-todo" }] },
            { id: "todo_scratch", title: "临时调研", status: "running", origin: "conv1", agents: [{ machine_id: "mac", session_id: "s-persona-scratch" }] },
          ],
        });
      }
      if (path === "/api/v1/machines") return json({ machines: [mac, devbox] });
      if (path === "/api/v1/sessions") {
        return json({
          sessions: [homeTask, symlinkHomeTask, personaScratchTask, codexNewChat, personaTodoOffline, codexTmpProbe, randomOfflineCli],
          total: 7,
          has_more: false,
          revision: "r2",
        });
      }
      if (path === "/api/v1/workspaces") {
        return json({
          workspaces: [{ machine_id: "mac", source: "herdr", workspace_id: "w8", title: "demo", cwd: "/Users/demo", workspace_kind: "folder", available: true }],
        });
      }
      return json({});
    }));
    await refresh();
    await render();
    await flush();

    const text = agentsBlock().textContent ?? "";
    expect(text).toContain("new-chat-1");
    expect(text).toContain("论文写作启动");
    expect(text).toContain("补充项目任务结论");
    expect(text).not.toContain("收窄迁移范围至应用可见会话");
    expect(text).not.toContain("修复远程主页直起会话");
    expect(text).not.toContain("默认隐藏临时目录调研");
    expect(text).not.toContain("todo_scratch");
    expect(text).not.toContain("临时探测脚本");
    expect(text).not.toContain("随手终端历史");

    // Switching to By status via the list menu still shows the active ~/.persona/scratch task in 进行中!
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Agent 列表选项"]')!.click();
      await Promise.resolve();
    });
    const stateItem = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "按状态")!;
    await act(async () => {
      stateItem.click();
      await Promise.resolve();
    });
    await flush();
    const stateText = agentsBlock().textContent ?? "";
    expect(stateText).toContain("默认隐藏临时目录调研");
  });
});

describe("group controls in every Agents view", () => {
  it.each(["state", "repo"])("opens and folds all levels in %s without folding the block", async (mode) => {
    localStorage.setItem("persona.agentGrouping.v2", "1");
    localStorage.setItem("persona.agentGrouping", mode);
    vi.stubGlobal("fetch", hub(() => json({ todos: [todo] })));
    await refresh();
    await render();
    const action = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const disclosures = () => [...agentsBlock().querySelectorAll<HTMLButtonElement>("[data-sidebar-group-heading] button[aria-expanded]")].filter((b) => !b.closest("[data-sidebar-agents-controls]"));
    expect(disclosures().length).toBeGreaterThan(0);
    expect(host.querySelectorAll("[data-sidebar-agents-controls] [data-testid=agents-fold-all]")).toHaveLength(1);
    await act(async () => { action("全部折叠").click(); await Promise.resolve(); });
    expect(disclosures().every((b) => b.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(grouping()?.closest("[inert]") ?? null).toBeNull();
    await flush();
    await act(async () => { action("全部展开").click(); await Promise.resolve(); });
    expect(disclosures().every((b) => b.getAttribute("aria-expanded") === "true")).toBe(true);
    await flush();
    const first = disclosures()[0]!;
    await act(async () => { action("全部折叠").click(); await Promise.resolve(); });
    await flush();
    await act(async () => { first.click(); await Promise.resolve(); });
    await flush();
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(action("全部折叠")).not.toBeNull();
    await act(async () => { action("全部折叠").click(); await Promise.resolve(); });
    expect(first.getAttribute("aria-expanded")).toBe("false");
  });
});

// Collapse all / Expand all act on the list under the controls only (#6447): the grouping tabs, the quick filters and
// the title row's Filter (#6589: the list has no search field of its own) stay on screen while every group folds to its
// heading; the chat-list view has no groups to fold to, so it has no button (a first fix folded the whole block there,
// the controls with it).
describe("the fold-all button keeps the Agents controls", () => {
  /** On screen: not inside an inert box or a closed Collapse (0fr), the two ways the sidebar folds. */
  const onScreen = (el: Element | null | undefined) => {
    for (let e: Element | null = el ?? null; e; e = e.parentElement) {
      if (e.hasAttribute("inert") || (e as HTMLElement).style?.gridTemplateRows === "0fr") return false;
    }
    return Boolean(el);
  };
  const controls = () => ({
    tabs: onScreen(grouping()),
    filters: onScreen(agentsBlock().querySelector(`[role="radiogroup"][aria-label="${t("sidebar.quick_filters")}"]`)),
    filter: onScreen(agentsBlock().querySelector("[data-sidebar-agents-controls] [data-testid=agent-filter-button]")),
  });
  const everyControl = { tabs: false, filters: true, filter: true };
  /** The agent's title, wherever the grouping draws it. */
  const agentShown = () => {
    const walk = document.createTreeWalker(agentsBlock(), NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.textContent?.includes(agent.title!) && onScreen(n.parentElement)) return true;
    return false;
  };
  const headings = () => [...agentsBlock().querySelectorAll<HTMLButtonElement>("[data-sidebar-group-heading] button[aria-expanded]")]
    .filter((b) => !b.closest("[data-sidebar-agents-controls]") && onScreen(b));
  const foldAll = () => host.querySelector<HTMLButtonElement>("[data-sidebar-agents-controls] [data-testid=agents-fold-all]");
  /** The glyph an icon draws, and the one the button shows: corners in (Collapse all) or out (Expand all). */
  const glyph = (name: IconName) => renderToStaticMarkup(<Icon name={name} />).match(/ d="([^"]+)"/)?.[1];
  const shows = () => foldAll()?.querySelector("path")?.getAttribute("d");
  const press = async () => {
    await act(async () => { foldAll()!.click(); await Promise.resolve(); });
    await flush();
  };

  it.each(["state", "repo"])("folds %s to its group headings and opens it again, the controls staying", async (mode) => {
    localStorage.setItem("persona.agentGrouping.v2", "1");
    localStorage.setItem("persona.agentGrouping", mode);
    const expectedControls = everyControl;
    vi.stubGlobal("fetch", hub(() => json({ todos: [todo] })));
    await refresh();
    await render();
    expect(controls()).toEqual(expectedControls);
    expect(agentShown()).toBe(true);
    expect(foldAll()!.getAttribute("aria-label")).toBe("全部折叠");
    expect(shows()).toBe(glyph("foldToggle"));

    await press();
    expect(controls()).toEqual(expectedControls);
    expect(headings().length).toBeGreaterThan(0);
    expect(headings().every((b) => b.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(agentShown()).toBe(false);
    expect(foldAll()!.getAttribute("aria-label")).toBe("全部展开");
    expect(shows()).toBe(glyph("unfoldToggle"));

    await press();
    expect(controls()).toEqual(expectedControls);
    expect(headings().every((b) => b.getAttribute("aria-expanded") === "true")).toBe(true);
    expect(agentShown()).toBe(true);
    expect(shows()).toBe(glyph("foldToggle"));
  });

  it("has no button in the chat-list view, whose rows stay under the controls", async () => {
    localStorage.setItem("persona.agentGrouping", "repo");
    localStorage.setItem("persona.agentChatList", "1");
    vi.stubGlobal("fetch", hub(() => json({ todos: [todo] })));
    await refresh();
    await render();
    expect(host.querySelector("[data-testid=agent-chatlist-section]")).not.toBeNull();
    expect(foldAll()).toBeNull();
    expect(controls()).toEqual(everyControl);
    expect(agentShown()).toBe(true);
  });
});

describe("a hub without todos (GET /todos 404)", () => {
  it("opens on merged 仓库 default without the grouping bar and exposes 按仓库 / 按状态 in the list menu", async () => {
    vi.stubGlobal("fetch", hub(() => json({ error: "not found" }, 404)));
    await refresh();
    await render();
    expect(grouping()).toBeNull();
    expect(agentsBlock().textContent).toContain("weather");
    expect(agentsBlock().textContent).toContain("改发布脚本");
    expect(agentsBlock().textContent).not.toContain("加载中…");
    expect(localStorage.getItem("persona.agentGrouping")).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Agent 列表选项"]')!.click());
    const labels = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map((el) => el.textContent);
    expect(labels).toEqual(["按仓库", "按状态"]);
  });
});

describe("relative-time Agents filters", () => {
  it("expires a session as the since window passes", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-11-15T12:00:00Z");
    vi.setSystemTime(start);
    const aging = { ...agent, updated_at: new Date(start.getTime() - 24 * 60 * 60 * 1000 + 30_000).toISOString() };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/api/v1/todos")) return json({ todos: [todo] });
      if (url.endsWith("/api/v1/sessions")) return json({ sessions: [aging] });
      if (url.endsWith("/api/v1/machines")) return json({ machines: [mac] });
      return json({});
    }));
    filterAgentList("since:24h");
    await refresh();
    await render();
    expect(agentsBlock().textContent).toContain(agent.title);
    expect(agentsBlock().textContent).not.toContain(t("sidebar.no_match"));

    await act(async () => { vi.advanceTimersByTime(61_000); await Promise.resolve(); });
    await flush();
    expect(agentsBlock().textContent).not.toContain(agent.title);
    expect(agentsBlock().textContent).toContain(t("sidebar.no_match"));
  });
});
