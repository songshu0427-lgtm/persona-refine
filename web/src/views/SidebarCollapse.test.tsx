// @vitest-environment jsdom
// The sidebar folds (#2524): to a rail of icons with its button or ⌘⌥B / Ctrl+Alt+B (kept across reloads), and each of
// its blocks under its title: Pages, Agents, and the groups inside Agents, each fold kept in this browser.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// jsdom has no matchMedia (the sidebar's modules read it when they load) and no ResizeObserver (its highlight)
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
});
import { COLLAPSED_KEY, getLayout, setSidebarCollapsed, useLayout } from "../lib/layout";
import { setAllFolded } from "../lib/sidebar-api";
import { refresh, reset } from "../lib/store";
import type { AssistantInfo, Session } from "../lib/types";
import { checkBinding, eventChord, getBindings, matchShortcut } from "../lib/shortcuts";
import { useShortcuts } from "../lib/use-shortcuts";
import { initI18n } from "../i18n";
import { NavGrid, Sidebar, SidebarRail, useNavPages } from "./Sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name);
const sectionBody = (title: string) => button(title)!.closest("[data-sidebar-group]")!.querySelector(":scope > .flex.flex-col") as HTMLElement | null;
/** A hub with one computer and one working agent, so the Agents list has a group (the fold-all button needs one, #6447). */
const withAgent = async () => {
  const agent: Session = { machine_id: "mac", session_id: "s1", title: "改发布脚本", cwd: "/code/a", status: "working", state: "working" };
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    const path = new URL(url, "http://x").pathname;
    const body = path === "/api/v1/sessions" ? { sessions: [agent] } : path === "/api/v1/machines" ? { machines: [{ id: "mac", name: "工作电脑", online: true }] } : {};
    return Promise.resolve(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }));
  }));
  await refresh();
};

beforeEach(() => {
  localStorage.clear();
  setSidebarCollapsed(false);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { headers: { "Content-Type": "application/json" } }))));
  history.replaceState(null, "", "/");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  reset();
  vi.unstubAllGlobals();
});

describe("folding the whole sidebar", () => {
  it("has a button at the top that folds it to the rail and keeps that", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const fold = button("收起侧边栏")!;
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(fold.title).toContain("Ctrl+Alt+B");
    act(() => fold.click());
    expect(getLayout().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem(COLLAPSED_KEY)).toBe("1");
  });

  it("the rail keeps the pages as icons, their counts as dots, and its own way back", async () => {
    act(() => root.render(<SidebarRail route={{ name: "settings" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const links = [...host.querySelectorAll("nav a")].map((a) => a.getAttribute("aria-label"));
    expect(links).toEqual(expect.arrayContaining(["Persona", "总览", "收件箱", "定时任务", "知识库", "机器", "设置"]));
    expect(host.querySelector('a[aria-label="设置"]')!.getAttribute("aria-current")).toBe("page");
    expect(host.textContent).toBe(""); // icons only: no labels, no numbers
    const open = button("展开侧边栏")!;
    expect(open.getAttribute("aria-expanded")).toBe("false");
    setSidebarCollapsed(true);
    act(() => open.click());
    expect(getLayout().sidebarCollapsed).toBe(false);
  });
});

describe("the focus across a fold (web usability audit item 23)", () => {
  // as App.tsx draws the column: the rail in place of the sidebar, so the button pressed is taken away
  function Column({ shortcuts = false }: { shortcuts?: boolean }) {
    const folded = useLayout().sidebarCollapsed;
    return (
      <div data-sidebar-column>
        {shortcuts && <Keys />}
        {folded ? <SidebarRail route={{ name: "todos" }} onSearch={() => {}} onNewAgent={() => {}} /> : <Sidebar route={{ name: "todos" }} onSearch={() => {}} onNewAgent={() => {}} />}
      </div>
    );
  }
  function Keys() {
    useShortcuts({ route: { name: "todos" }, narrow: false, toggleDrawer: () => {} });
    return null;
  }

  it("moves to the expand button after folding by the keyboard, and back to collapse after opening", async () => {
    act(() => root.render(<Column />));
    await flush();
    const fold = button("收起侧边栏")!;
    fold.focus();
    act(() => fold.click()); // Enter and Space on a focused button click it
    expect(getLayout().sidebarCollapsed).toBe(true);
    expect(document.activeElement).toBe(button("展开侧边栏"));
    act(() => button("展开侧边栏")!.click());
    expect(getLayout().sidebarCollapsed).toBe(false);
    expect(document.activeElement).toBe(button("收起侧边栏"));
  });

  it("takes no focus when the button was not focused (Safari doesn't focus a clicked button)", async () => {
    act(() => root.render(<Column />));
    await flush();
    act(() => button("收起侧边栏")!.click());
    expect(getLayout().sidebarCollapsed).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the focus in the column when the shortcut folds it from a row inside", async () => {
    act(() => root.render(<Column shortcuts />));
    await flush();
    host.querySelector<HTMLAnchorElement>('a[href="/todos"]')!.focus();
    act(() => void dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, altKey: true, bubbles: true, cancelable: true })));
    expect(getLayout().sidebarCollapsed).toBe(true);
    expect(document.activeElement).toBe(button("展开侧边栏"));
  });
});

describe("localized page names in the drawer and desktop sidebar (#3579)", { timeout: 30_000 }, () => {
  const locales = [
    { lang: "en", full: ["Overview", "Inbox", "Health", "Scheduled tasks", "Knowledge", "Machines"], short: ["Home", "Inbox", "Health", "Tasks", "KB", "Hosts"] },
    { lang: "ja", full: ["概要", "受信トレイ", "ヘルスケア", "定期タスク", "ナレッジ", "マシン"], short: ["概要", "受信", "健康", "定期", "ナレッジ", "マシン"] },
    { lang: "zh-Hans", full: ["总览", "收件箱", "健康", "定时任务", "知识库", "机器"], short: ["总览", "收件箱", "健康", "定时任务", "知识库", "机器"] },
  ] as const;
  const paths = ["/overview", "/inbox", "/health", "/routines", "/kb", "/machines"];
  const pageLink = (path: string) => host.querySelector<HTMLAnchorElement>(`a[href="${path}"]`)!;
  function DrawerPages() {
    const { pages } = useNavPages();
    return <NavGrid pages={pages} activeKey="home" go={() => () => {}} />;
  }

  afterEach(() => initI18n("zh-Hans"), 30_000);

  it.each(locales)("uses short visible names and full accessible names in $lang", async ({ lang, full, short }) => {
    await initI18n(lang);
    act(() => root.render(<DrawerPages />));
    await flush();
    paths.forEach((path, i) => {
      const link = pageLink(path);
      expect(link.textContent).toBe(short[i]);
      expect(link.title).toBe(full[i]);
      expect(link.getAttribute("aria-label")).toBe(full[i]);
      expect(link.getAttribute("aria-current")).toBe(i === 0 ? "page" : null);
    });
  });

  it.each(locales)("keeps full names in desktop rows and the icon rail in $lang", async ({ lang, full }) => {
    await initI18n(lang);
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    paths.forEach((path, i) => expect(pageLink(path).textContent).toBe(full[i]));

    act(() => root.render(<SidebarRail route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    paths.forEach((path, i) => {
      const link = pageLink(path);
      expect(link.textContent).toBe("");
      expect(link.title).toBe(full[i]);
      expect(link.getAttribute("aria-label")).toBe(full[i]);
      expect(link.getAttribute("aria-current")).toBe(i === 0 ? "page" : null);
    });
  });
});

describe("the shortcut", () => {
  function Shell({ narrow, toggleDrawer }: { narrow: boolean; toggleDrawer: () => void }) {
    useShortcuts({ route: { name: "home" }, narrow, toggleDrawer });
    return null;
  }
  const press = () => dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));

  it("is Mod+Alt+B: Mod+B is already the right panel's, Mod+Shift+B the browser's", () => {
    const b = getBindings();
    expect(b["left-sidebar"]).toBe("Mod+Alt+B");
    expect(b["right-panel"]).toBe("Mod+B");
    expect(checkBinding("left-sidebar", { mod: true, alt: false, shift: false, key: "B" }, b, "other")).toMatchObject({ ok: false, reason: "conflict", with: "right-panel" });
    expect(checkBinding("left-sidebar", { mod: true, alt: false, shift: true, key: "B" }, b, "other")).toMatchObject({ ok: false, reason: "reserved" });
    const ev = { key: "b", code: "KeyB", ctrlKey: true, metaKey: false, altKey: true, shiftKey: false };
    expect(eventChord(ev, "other")?.mod).toBe(true);
    expect(matchShortcut(ev, b, "other")?.def.id).toBe("left-sidebar");
    expect(matchShortcut({ ...ev, ctrlKey: false, metaKey: true }, b, "mac")?.def.id).toBe("left-sidebar");
  });

  it("folds and opens the column on a wide screen, kept in this browser", () => {
    const drawer = vi.fn();
    act(() => root.render(<Shell narrow={false} toggleDrawer={drawer} />));
    press();
    expect(getLayout().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem(COLLAPSED_KEY)).toBe("1");
    press();
    expect(getLayout().sidebarCollapsed).toBe(false);
    expect(drawer).not.toHaveBeenCalled();
  });

  it("still opens and closes the drawer on a narrow screen, folding nothing", () => {
    const drawer = vi.fn();
    act(() => root.render(<Shell narrow toggleDrawer={drawer} />));
    press();
    expect(drawer).toHaveBeenCalledTimes(1);
    expect(getLayout().sidebarCollapsed).toBe(false);
  });
});

describe("folding a block of the sidebar", () => {
  it("folds 页面 under its title and keeps it", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const title = button("页面")!;
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect(sectionBody("页面")).not.toBeNull();
    act(() => title.click());
    expect(title.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("fold:pages")).toBe("1");
    expect(sectionBody("页面")).toBeNull();
    // the Persona row stays above it
    expect(host.querySelector('a[title="Persona 的主对话"]')).not.toBeNull();
  });

  it("folds a section instantaneously while animating its chevron cleanly", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const title = button("页面")!;
    const chevron = title.querySelector("svg")!;
    const motion = (el: HTMLElement | SVGElement) => ({ duration: el.style.transitionDuration, curve: el.style.transitionTimingFunction });
    expect(motion(chevron)).toEqual({ duration: "var(--sidebar-fold-open)", curve: "var(--sidebar-fold-open-ease)" });
    expect(chevron.style.transform).toBe("none");

    act(() => title.click());
    expect(motion(chevron)).toEqual({ duration: "var(--sidebar-fold-close)", curve: "var(--sidebar-fold-close-ease)" });
    expect(chevron.style.transform).toBe("rotate(-90deg)");
    expect(sectionBody("页面")).toBeNull();
  });

  it("folds the whole Agents block,「+」 staying on its title", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const title = button("Agents")!;
    act(() => title.click());
    expect(title.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("fold:agents")).toBe("1");
    expect(button("新建 Agent")).toBeDefined();
  });

  it("hides the redundant grouping bar and switches grouping through the list menu", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(host.querySelector('[role="radiogroup"][aria-label="Agent 分组"]')).toBeNull();
    act(() => button("Agent 列表选项")!.click());
    const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(menuItems().map((el) => el.textContent)).toEqual(["按仓库", "按状态"]);
    expect(menuItems()[0].getAttribute("aria-checked")).toBe("true");
    act(() => menuItems()[1].click());
    expect(localStorage.getItem("persona.agentGrouping")).toBe("state");
    expect(host.querySelector('[role="radiogroup"][aria-label="Agent 分组"]')).toBeNull();
    act(() => button("Agent 列表选项")!.click());
    expect(menuItems()[1].getAttribute("aria-checked")).toBe("true");
    act(() => menuItems()[0].click());
    expect(localStorage.getItem("persona.agentGrouping")).toBe("repo");
  });

  it("keeps a grouping chosen before in the list menu", async () => {
    localStorage.setItem("persona.agentGrouping.v2", "1");
    localStorage.setItem("persona.agentGrouping", "state");
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    act(() => button("Agent 列表选项")!.click());
    const stateItem = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.includes("按状态"))!;
    expect(stateItem.getAttribute("aria-checked")).toBe("true");
  });

  it("starts as it was left", async () => {
    localStorage.setItem("fold:pages", "1");
    localStorage.setItem("fold:agents", "1");
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(button("页面")!.getAttribute("aria-expanded")).toBe("false");
    expect(button("Agents")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves 页面 and Agents open when every group folds (their titles stay to read)", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    act(() => setAllFolded(true));
    expect(button("页面")!.getAttribute("aria-expanded")).toBe("true");
    expect(button("Agents")!.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("fold:pages")).toBeNull();
  });
});

describe("ordering the Agents list (G099)", () => {
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((el) => el.textContent?.includes(label));

  it("offers 状态优先 / 最近更新 under 仓库 and keeps the choice", async () => {
    localStorage.setItem("persona.agentGrouping", "repo");
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    act(() => button("Agent 列表选项")!.click());
    expect(item("状态优先")).toBeDefined();
    expect(item("按仓库")).toBeDefined();
    act(() => item("最近更新")!.click());
    await flush();
    expect(localStorage.getItem("persona.agentSort")).toBe("updated");
    expect(button("Agent 列表选项：最近更新")).toBeDefined();
  });

  it("omits sorts under 按状态 while keeping grouping choices in the list menu", async () => {
    localStorage.setItem("persona.agentGrouping.v2", "1");
    localStorage.setItem("persona.agentGrouping", "state");
    localStorage.setItem("persona.agentSort", "updated");
    await withAgent();
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(host.querySelector('[aria-label^="Agent 列表选项"]')).not.toBeNull();
    act(() => button("Agent 列表选项")!.click());
    expect(item("状态优先")).toBeUndefined();
    expect(item("按状态")).toBeDefined();
    expect(host.querySelector("[data-sidebar-agents-controls] [data-testid=agents-fold-all]")).not.toBeNull();
  });
});

describe("the Agents fold-all button (#3027, #6447)", () => {
  it("is the only 全部折叠 / 全部展开: the list menu does not repeat them", async () => {
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const menu = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === "Agent 列表选项")!;
    act(() => menu.click());
    await flush();
    const item = (label: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitem], [role=menuitemradio], [role=menuitemcheckbox]")].find((el) => el.textContent?.includes(label));
    expect(item("按状态")).toBeDefined();
    expect(item("全部折叠")).toBeUndefined();
    expect(item("全部展开")).toBeUndefined();
  });

  it("opens with 全部展开 the spaces folded by hand, and leaves the other blocks", async () => {
    localStorage.setItem("fold:space:mac/a", "1");
    localStorage.setItem("persona.agentGrouping", "machine");
    await withAgent();
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    const fold = () => host.querySelector<HTMLButtonElement>("[data-sidebar-agents-controls] [data-testid=agents-fold-all]")!;
    if (fold().getAttribute("aria-label") === "全部折叠") {
      act(() => fold().click());
      await flush();
    }
    expect(fold().getAttribute("aria-label")).toBe("全部展开");
    act(() => fold().click());
    await flush();
    expect(localStorage.getItem("fold:space:mac/a")).toBe("0");
    expect(localStorage.getItem("fold:persona")).toBeNull();
    expect(button("Agents")!.getAttribute("aria-selected") ?? button("Agents")!.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("the main conversation: the column's first row, Main chat with its home symbol (#10544)", () => {
  const conv = (id: string, title: string): Session => ({ machine_id: "hub", session_id: id, title, cwd: "/", status: "idle", state: "idle", assistant: true, pending_interactions: id === "main" ? 2 : 0 });
  const assistant: AssistantInfo = { machine_id: "hub", main: "main", leaders: ["c1"], conversations: [conv("main", "Persona"), conv("c1", "整理周报")] };
  const mainTabButton = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-primary-tabs"] [role="tab"]')].find((b) => b.textContent?.trim() === "主对话");
  const mainRow = () => host.querySelector<HTMLAnchorElement>('[data-sidebar-sticky] a[title="Persona 的主对话"]')!;
  const load = async () => {
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const body = new URL(url, "http://x").pathname === "/api/v1/assistant" ? assistant : {};
      return Promise.resolve(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }));
    }));
    await act(() => refresh());
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
  };

  it("puts Persona chats (New chat, directions, conversations) cleanly inside the 主对话 tab and rail without popping in above Agents", async () => {
    const newChats = () => [...host.querySelectorAll<HTMLAnchorElement>('a[href="/persona/new"]')];
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(newChats()).toEqual([]);
    await load();
    // No surprise pop-in Persona 对话 section shifting layout above Agents
    expect(button("Persona 对话")).toBeUndefined();
    expect(mainTabButton()).toBeDefined();
    act(() => mainTabButton()!.click());
    await flush();
    const panel = host.querySelector<HTMLElement>('[data-testid="agent-main-chats"]')!;
    expect(panel).not.toBeNull();
    expect(newChats()).toHaveLength(1);
    expect(panel.contains(newChats()[0])).toBe(true);
    expect(panel.textContent).toContain("整理周报");
    // the open new chat page lights the row in the 主对话 tab and the icon in the rail
    act(() => root.render(<Sidebar route={{ name: "persona-new" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(newChats()[0].getAttribute("aria-current")).toBe("page");
    act(() => root.render(<SidebarRail route={{ name: "persona-new" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(newChats()[0].getAttribute("aria-label")).toBe("新对话");
    expect(newChats()[0].getAttribute("aria-current")).toBe("page");
  });

  it("is the first row, above the pages, with the app's mark, a 主对话 mark, a line under it, and stays pinned", async () => {
    await load();
    const rows = [...host.querySelectorAll<HTMLAnchorElement>("[data-sidebar-rows] a")];
    expect(rows[0]).toBe(mainRow());
    expect(mainRow().textContent).toContain("主对话");
    // One Main chat title instead of another assistant face and name.
    const mark = mainRow().querySelector("[data-row-line]:not([data-draft])");
    expect(mark).toBeNull();
    expect(mainRow().querySelector('path[d^="M3 10.5 12 3"]')).not.toBeNull();
    expect(mainRow().querySelector("canvas,img")).toBeNull();
    expect(mainRow().textContent).toContain("2"); // its pending count
    // the line parts it from the pages, which come after it
    const line = host.querySelector("[data-persona-divider]")!;
    expect(mainRow().compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(button("页面")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelectorAll("[data-persona-divider]")).toHaveLength(1);
    expect(host.querySelector('a[href="/persona/main"]')).toBeNull();
    // its ⋯ opens the conversation's menu
    expect(mainRow().parentElement!.querySelector('button[aria-label="对话的操作"]')).not.toBeNull();
  });

  it("stays on show however 页面 and Agents are folded", async () => {
    await load();
    act(() => button("Agents")!.click());
    act(() => button("页面")!.click());
    expect(mainRow()).not.toBeNull();
    expect(mainRow().closest("[inert]")).toBeNull();
  });

  it("is drawn while the first load is out, before the hub answers", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(host.querySelector("[data-sidebar-rows] a")).toBe(mainRow());
    expect(host.querySelector("[data-persona-divider]")).not.toBeNull();
  });

  it("shows unread dot on 主对话 tab and on finished unread secondary Persona chats", async () => {
    const unreadAssistant: AssistantInfo = {
      machine_id: "hub",
      main: "main",
      conversations: [
        conv("main", "Persona"),
        { ...conv("c-unread", "webparse业务逻辑定位"), status: "done", state: "unread" },
        { ...conv("c-idle", "迁移会话"), status: "done", state: "idle" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const body = new URL(url, "http://x").pathname === "/api/v1/assistant" ? unreadAssistant : {};
      return Promise.resolve(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }));
    }));
    await act(() => refresh());
    act(() => root.render(<Sidebar route={{ name: "home" }} onSearch={() => {}} onNewAgent={() => {}} />));
    await flush();
    expect(mainTabButton()?.querySelector('[data-state="unread"]')).not.toBeNull();
    act(() => mainTabButton()!.click());
    await flush();
    const unreadLink = host.querySelector<HTMLAnchorElement>('a[href="/persona/c-unread"]')!;
    const idleLink = host.querySelector<HTMLAnchorElement>('a[href="/persona/c-idle"]')!;
    expect(unreadLink.querySelector('[data-shape="glow"][data-state="unread"]')).not.toBeNull();
    expect(idleLink.querySelector('[data-state]')).toBeNull();
  });
});
