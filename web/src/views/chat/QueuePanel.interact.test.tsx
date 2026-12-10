// @vitest-environment jsdom
// The queued messages at the top of the composer, as cindy's pending queue (#5327): each row's actions and the hub
// requests they make, reordering from the handle by keyboard and by dragging, the fold past four rows, Send now at one
// press, and relayed rows that only show. The markup checks are in ChatDock.test.tsx.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import type { Session } from "../../lib/types";
import { QueuePanel } from "./QueuePanel";

vi.mock("../../lib/api", async (orig) => ({ ...(await orig<typeof import("../../lib/api")>()), api: vi.fn() }));
const calls = () => vi.mocked(api).mock.calls.map(([path, init]) => [path, (init as { json?: unknown } | undefined)?.json]);

const session = { machine_id: "m", session_id: "s", agent: "claude", state: "working", cwd: "/tmp/x", queued: ["第一条", "第二条", "第三条"] } as unknown as Session;

let host: HTMLDivElement;
let root: Root;
const render = (ui: React.ReactNode) => act(() => root.render(ui));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.mocked(api).mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const rows = () => [...host.querySelectorAll<HTMLElement>("[data-queue-row]")];
const texts = () => rows().map((r) => r.querySelector("[data-queue-row-body]")!.textContent);
const within = (row: number, sel: string) => rows()[row].querySelector<HTMLElement>(sel)!;
const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const key = (el: Element, k: string) => act(() => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe("QueuePanel row actions", () => {
  it("pulls a message back to edit or deletes it, re-queueing the others in order", async () => {
    vi.mocked(api).mockResolvedValue({ queue: ["第一条", "第二条", "第三条"] });
    const withdrawn: string[] = [];
    render(<QueuePanel session={session} draftKey="qp-edit" canEdit onWithdrawn={(t) => void withdrawn.push(t)} />);
    click(within(1, "[data-queue-edit]"));
    await settle();
    click(within(2, "[data-queue-delete]"));
    await settle();
    expect(calls()).toEqual([
      ["/sessions/m/s/queue", { keep: [0, 2] }],
      ["/sessions/m/s/queue", { keep: [0, 1] }],
    ]);
    expect(withdrawn).toEqual(["第二条", "第三条"]);
  });

  it("sends every queued message at one press, with no dialog; its tooltip and description say what happens", async () => {
    vi.mocked(api).mockResolvedValue({});
    render(<QueuePanel session={session} draftKey="qp-send" canEdit />);
    const send = within(2, "[data-send-now]");
    expect(send.getAttribute("aria-label")).toBe("现在就把排队的消息全部发给 Claude，不用等到下一步");
    expect(document.getElementById(send.getAttribute("aria-describedby")!)!.textContent).toContain("Claude 会马上收到");
    expect(send.title).toBe("现在就把排队的消息全部发给 Claude，不用等到下一步\nClaude 会马上收到，不用等到下一步。它正在跑的命令会转到后台继续；正在写的回复会带上你的消息重新开始。");
    click(send);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(calls()).toEqual([["/sessions/m/s/queue/send-now", {}]]);
    await settle();
  });

  it("says in the Persona chat's words what sending now does", () => {
    const persona = { ...session, agent: undefined, assistant: true, queued: ["我的"] } as unknown as Session;
    render(<QueuePanel session={persona} draftKey="qp-persona-send" canEdit persona="Nova" />);
    const send = within(0, "[data-send-now]");
    expect(send.getAttribute("aria-label")).toBe("现在就把排队的消息全部发给 Nova，不用等到下一步");
    expect(document.getElementById(send.getAttribute("aria-describedby")!)!.textContent).toContain("Nova 会马上收到");
  });

  it("shows a spinner where the busy row's actions were and takes no other action meanwhile", async () => {
    let answer: (v: unknown) => void = () => {};
    vi.mocked(api).mockReturnValue(new Promise((r) => (answer = r)));
    render(<QueuePanel session={session} draftKey="qp-busy" canEdit />);
    click(within(0, "[data-queue-delete]"));
    expect(rows()[0].querySelector("[data-queue-actions]")).toBeNull();
    expect(within(1, "[data-queue-delete]").hasAttribute("disabled")).toBe(true);
    click(within(1, "[data-queue-delete]"));
    expect(api).toHaveBeenCalledTimes(1);
    answer({ queue: session.queued });
    await settle();
    expect(within(1, "[data-queue-delete]").hasAttribute("disabled")).toBe(false);
  });

  it("collapses the relayed rows into one line, which opens to their read-only rows (#4342, #6394)", () => {
    const persona = { ...session, agent: undefined, assistant: true, queued: ["我的", "来自「日报」：汇总"], queued_relayed: 1 } as unknown as Session;
    render(<QueuePanel session={persona} draftKey="qp-relayed" canEdit persona="Nova" />);
    // collapsed: the owner's row stays, the relayed one is only the summary line
    expect(rows()).toHaveLength(1);
    const summary = host.querySelector<HTMLElement>("[data-queue-relayed-summary]")!;
    expect(summary.textContent).toContain("1 条消息来自其他对话 · 对话空闲后送达");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-queue-relayed-list]")).toBeNull();
    // the user's own row has nothing to move past
    expect(rows()[0].querySelector("[data-queue-handle]")).toBeNull();
    expect(rows()[0].querySelector("[data-send-now]")).not.toBeNull();
    // open: the relayed row appears, still with no handle and no actions, and the note says where it came from
    click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(rows()).toHaveLength(2);
    expect(rows()[1].querySelector("button")).toBeNull();
    expect(rows()[1].querySelector("[data-queue-note]")).toBeNull();
    expect(rows()[1].querySelector("[data-queue-from]")!.textContent).toBe("日报");
    click(summary);
    expect(host.querySelector("[data-queue-relayed-list]")).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it("only shows a runtime Agent's queue: the node takes no edit, reorder or Send now there (#8142)", () => {
    // a Claude Code Agent on Paseo: its queue is Claude Code's, read off its transcript
    const paseo = { ...session, source_kind: "runtime", source_instance_id: "paseo", launcher: "my-claude" } as unknown as Session;
    render(<QueuePanel session={paseo} draftKey="qp-runtime" canEdit />);
    expect(texts()).toEqual(["第一条", "第二条", "第三条"]);
    for (const r of rows()) expect(r.querySelector("button")).toBeNull();
    expect(host.querySelector("[data-queue-explain]")).toBeNull();
  });

  it("enables edit, delete, reorder and Send now for a runtime that declares queue capabilities", async () => {
    vi.mocked(api).mockResolvedValueOnce({ queue: ["第一条", "第二条"], images: [null, null] });
    vi.mocked(api).mockResolvedValueOnce({ sent: true, combined: ["第二条"] });
    const agy = {
      ...session,
      agent: "agy",
      agent_label: "Antigravity",
      source_kind: "runtime",
      source_instance_id: "agy",
      queued: ["第一条", "第二条"],
      capabilities: { read: true, send: true, interrupt: true, queue_edit: true, queue_send_now: true },
    } as unknown as Session;
    const withdrawn: string[] = [];
    render(<QueuePanel session={agy} draftKey="qp-agy" canEdit onWithdrawn={(raw) => void withdrawn.push(raw)} />);
    expect(host.querySelector("[data-queue-header]")?.textContent).toContain("排队中 2 条");
    expect(within(0, "[data-send-now]")).not.toBeNull();
    expect(within(0, "[data-queue-edit]")).not.toBeNull();
    expect(within(0, "[data-queue-delete]")).not.toBeNull();
    click(within(0, "[data-queue-edit]"));
    await settle();
    click(within(0, "[data-send-now]"));
    await settle();
    expect(calls()).toEqual([
      ["/sessions/m/s/queue", { keep: [1] }],
      ["/sessions/m/s/queue/send-now", {}],
    ]);
    expect(withdrawn).toEqual(["第一条", "第二条"]);
  });
});

describe("QueuePanel reorder", () => {
  it("moves a message with ↑ ↓ Home End on its handle, keeping the new order until the hub pushes it", async () => {
    vi.mocked(api).mockResolvedValue({});
    render(<QueuePanel session={session} draftKey="qp-keys" canEdit />);
    const handle = within(2, "[data-queue-handle]");
    handle.focus();
    key(handle, "ArrowUp");
    expect(calls()).toEqual([["/sessions/m/s/queue", { keep: [0, 2, 1] }]]);
    // shown in its new place at once, and the focus stays on it
    expect(texts()).toEqual(["第一条", "第三条", "第二条"]);
    expect(document.activeElement).toBe(handle);
    // nothing else moves until the hub has it
    key(handle, "ArrowUp");
    expect(api).toHaveBeenCalledTimes(1);
    await settle();
    render(<QueuePanel session={{ ...session, queued: ["第一条", "第三条", "第二条"] }} draftKey="qp-keys" canEdit />);
    key(within(1, "[data-queue-handle]"), "Home");
    key(within(0, "[data-queue-handle]"), "End");
    expect(calls().slice(1)).toEqual([["/sessions/m/s/queue", { keep: [1, 0, 2] }]]);
    await settle();
    render(<QueuePanel session={{ ...session, queued: ["第三条", "第一条", "第二条"] }} draftKey="qp-keys" canEdit />);
    key(within(0, "[data-queue-handle]"), "End");
    key(within(2, "[data-queue-handle]"), "ArrowDown");
    expect(calls().slice(2)).toEqual([["/sessions/m/s/queue", { keep: [1, 2, 0] }]]);
  });

  it("goes back to the hub's order when the reorder fails", async () => {
    vi.mocked(api).mockRejectedValue(new Error("nope"));
    render(<QueuePanel session={session} draftKey="qp-fail" canEdit />);
    key(within(0, "[data-queue-handle]"), "ArrowDown");
    expect(texts()).toEqual(["第二条", "第一条", "第三条"]);
    await settle();
    expect(texts()).toEqual(["第一条", "第二条", "第三条"]);
  });

  it("drags a message by its handle to where the pointer lets go", async () => {
    vi.mocked(api).mockResolvedValue({});
    render(<QueuePanel session={session} draftKey="qp-drag" canEdit />);
    // rows 24 px tall from the top of the page
    rows().forEach((r, i) => (r.getBoundingClientRect = () => ({ top: i * 24, height: 24, bottom: i * 24 + 24, left: 0, right: 300, width: 300, x: 0, y: i * 24, toJSON: () => ({}) })));
    const pointer = (type: string, y: number, at: EventTarget = window) => act(() => void at.dispatchEvent(new PointerEvent(type, { clientY: y, pointerId: 1, button: 0, bubbles: true })));
    pointer("pointerdown", 12, within(0, "[data-queue-handle]"));
    pointer("pointermove", 40);
    expect(texts()).toEqual(["第二条", "第一条", "第三条"]);
    pointer("pointermove", 70);
    expect(texts()).toEqual(["第二条", "第三条", "第一条"]);
    expect(api).not.toHaveBeenCalled();
    pointer("pointerup", 70);
    expect(calls()).toEqual([["/sessions/m/s/queue", { keep: [1, 2, 0] }]]);
    await settle();
    // let go where it started: nothing sent
    render(<QueuePanel session={{ ...session, queued: ["第二条", "第三条", "第一条"] }} draftKey="qp-drag" canEdit />);
    rows().forEach((r, i) => (r.getBoundingClientRect = () => ({ top: i * 24, height: 24, bottom: i * 24 + 24, left: 0, right: 300, width: 300, x: 0, y: i * 24, toJSON: () => ({}) })));
    pointer("pointerdown", 36, within(1, "[data-queue-handle]"));
    pointer("pointermove", 30);
    pointer("pointerup", 30);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe("QueuePanel fold", () => {
  it("shows three of five or more with N more, opens to all and folds back", () => {
    render(<QueuePanel session={{ ...session, queued: ["一", "二", "三", "四", "五", "六"] }} draftKey="qp-fold" canEdit />);
    expect(texts()).toEqual(["一", "二", "三"]);
    const fold = host.querySelector<HTMLButtonElement>("[data-queue-fold]")!;
    expect(fold.textContent).toBe("还有 3 条");
    click(fold);
    expect(texts()).toEqual(["一", "二", "三", "四", "五", "六"]);
    expect(fold.textContent).toBe("收起");
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    click(fold);
    expect(texts()).toHaveLength(3);
  });

  it("opens when a keyboard move takes a row past the fold, so it stays in view", () => {
    vi.mocked(api).mockResolvedValue({});
    render(<QueuePanel session={{ ...session, queued: ["一", "二", "三", "四", "五"] }} draftKey="qp-fold-move" canEdit />);
    key(within(0, "[data-queue-handle]"), "End");
    expect(calls()).toEqual([["/sessions/m/s/queue", { keep: [1, 2, 3, 4, 0] }]]);
    expect(texts()).toEqual(["二", "三", "四", "五", "一"]);
  });
});

// jsdom has no layout: a cut line is simulated by the getters of scrollWidth / clientWidth
describe("QueuePanel relayed group", () => {
  const persona = (queued: string[], relayed: number) => ({ ...session, agent: undefined, assistant: true, queued, queued_relayed: relayed }) as unknown as Session;
  const show = (queued: string[], relayed: number) => render(<QueuePanel session={persona(queued, relayed)} draftKey="qp-rg" canEdit persona="Nova" />);
  const group = () => host.querySelector<HTMLElement>("[data-queue-relayed-group]")!;
  const summary = () => host.querySelector<HTMLElement>("[data-queue-relayed-summary]")!;
  const ownList = () => host.querySelector('[role="list"].px-1.pt-1\\.5');
  const toggle = (row: number) => within(row, "[data-queue-relayed-toggle]");
  const body = (row: number) => within(row, "[data-queue-row-body]");

  const proto = HTMLElement.prototype;
  const saved = { sw: Object.getOwnPropertyDescriptor(proto, "scrollWidth"), cw: Object.getOwnPropertyDescriptor(proto, "clientWidth") };
  const cutLines = (cut: boolean) => {
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => (cut ? 300 : 100) });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 100 });
  };
  afterEach(() => {
    for (const [k, d] of [["scrollWidth", saved.sw], ["clientWidth", saved.cw]] as const) {
      if (d) Object.defineProperty(proto, k, d);
      else delete (proto as unknown as Record<string, unknown>)[k];
    }
  });

  it("renders nothing without a queue", () => {
    render(<QueuePanel session={{ ...session, queued: [] }} draftKey="qp-rg" canEdit />);
    expect(host.innerHTML).toBe("");
  });

  it("draws no relayed group for one own message", () => {
    render(<QueuePanel session={{ ...session, queued: ["只有一条"] }} draftKey="qp-rg" canEdit />);
    expect(rows()).toHaveLength(1);
    expect(host.querySelector("[data-queue-relayed-group]")).toBeNull();
    expect(host.querySelector("[data-queue-relayed-summary]")).toBeNull();
  });

  it("draws neither an own list nor a hairline when only relayed messages are queued", () => {
    show(["来自「主对话」：帮我看下日程", "来自「日报」：汇总"], 2);
    expect(ownList()).toBeNull();
    expect(host.querySelectorAll('[role="list"]')).toHaveLength(0);
    expect(group().className).not.toContain("border-t");
    expect(summary().textContent).toBe("2 条消息来自其他对话 · 对话空闲后送达");
    expect(summary().querySelector("svg")).not.toBeNull();
    click(summary());
    expect(rows()).toHaveLength(2);
    expect(rows().map((r) => r.querySelector("[data-queue-from]")!.textContent)).toEqual(["主对话", "日报"]);
    expect(texts()).toEqual(["帮我看下日程", "汇总"]);
    expect(host.textContent).not.toContain("来自「主对话」：");
    expect(rows()[0].getAttribute("aria-label")).toBe("排队的第 1 条：来自「主对话」 · 帮我看下日程 · 对话空闲后送达");
    expect(rows()[0].querySelector("[data-queue-note]")).toBeNull();
  });

  it("keeps the own rows' actions and a hairline above the relayed group with several of each", () => {
    show(["我的一", "我的二", "来自「主对话」：甲", "来自「日报」：乙"], 2);
    expect(ownList()).not.toBeNull();
    expect(group().className).toContain("border-t border-line");
    expect(summary().textContent).toContain("2 条消息来自其他对话");
    click(summary());
    expect(rows()).toHaveLength(4);
    for (const i of [0, 1]) {
      expect(within(i, "[data-queue-edit]")).not.toBeNull();
      expect(within(i, "[data-queue-delete]")).not.toBeNull();
    }
    for (const i of [2, 3]) {
      expect(rows()[i].querySelector("button")).toBeNull();
      expect(rows()[i].querySelector("[data-queue-relayed-toggle]")).toBeNull();
    }
  });

  it("shows a relayed line that is not a conversation_send as its raw text, with no from label", () => {
    show(["日报的通知", "督办消息"], 2);
    click(summary());
    expect(host.querySelector("[data-queue-from]")).toBeNull();
    expect(texts()).toEqual(["日报的通知", "督办消息"]);
    expect(rows()[0].getAttribute("aria-label")).toBe("排队的第 1 条：其他对话 · 日报的通知 · 对话空闲后送达");
    expect(rows()[0].querySelector("[data-queue-note]")).toBeNull();
  });

  it("has no send icon on a relayed row", () => {
    show(["来自「主对话」：甲"], 1);
    click(summary());
    expect(rows()[0].querySelector("svg")).toBeNull();
  });

  it("opens a cut relayed line in place with its toggle, and closes it again", () => {
    cutLines(true);
    show(["来自「主对话」：一段很长很长的话"], 1);
    click(summary());
    expect(toggle(0).getAttribute("aria-expanded")).toBe("false");
    expect(toggle(0).getAttribute("aria-label")).toBe("展开全文");
    expect(body(0).className).toContain("truncate");
    click(toggle(0));
    expect(toggle(0).getAttribute("aria-expanded")).toBe("true");
    expect(toggle(0).getAttribute("aria-label")).toBe("收起");
    expect(body(0).className).not.toContain("truncate");
    expect(body(0).className).toContain("whitespace-pre-wrap");
    click(toggle(0));
    expect(toggle(0).getAttribute("aria-expanded")).toBe("false");
    expect(body(0).className).toContain("truncate");
  });

  it("toggles a cut relayed line by a click on the row, unless text is selected", () => {
    cutLines(true);
    show(["来自「主对话」：一段很长很长的话"], 1);
    click(summary());
    click(body(0));
    expect(toggle(0).getAttribute("aria-expanded")).toBe("true");
    click(body(0));
    expect(toggle(0).getAttribute("aria-expanded")).toBe("false");
    const sel = vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "很长" } as unknown as Selection);
    click(body(0));
    sel.mockRestore();
    expect(toggle(0).getAttribute("aria-expanded")).toBe("false");
  });

  it("measures again on closing, so a line opened while cut and widened to fit keeps no toggle", () => {
    cutLines(true);
    show(["来自「主对话」：一段很长很长的话"], 1);
    click(summary());
    click(toggle(0));
    expect(toggle(0).getAttribute("aria-expanded")).toBe("true");
    cutLines(false); // the composer widened while the line was open
    expect(toggle(0).getAttribute("aria-expanded")).toBe("true");
    click(toggle(0));
    expect(host.querySelector("[data-queue-relayed-toggle]")).toBeNull();
    expect(body(0).className).toContain("truncate");
    click(body(0));
    expect(body(0).className).toContain("truncate");
  });

  it("offers no toggle when the relayed line fits", () => {
    cutLines(false);
    show(["来自「主对话」：短"], 1);
    click(summary());
    expect(host.querySelector("[data-queue-relayed-toggle]")).toBeNull();
    click(body(0));
    expect(body(0).className).toContain("truncate");
  });
});
