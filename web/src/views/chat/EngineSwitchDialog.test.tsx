// @vitest-environment jsdom
// AgentModelPill restricts existing chats to their current harness (hiding cross-harness launchers and skipping their
// model fetches), while EngineSwitchDialog preserves its confirmation UX and existing terminal Codex effort diagnostics.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { PanelProvider } from "../../lib/model-panel";
import { getSession, getState, upsertSession } from "../../lib/store";
import type { Session } from "../../lib/types";
import type { ModelPanelProps } from "../../ui/model-panel/ModelPanel";
import { EngineSwitchDialog } from "./EngineSwitchDialog";

vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
});
const panel = vi.hoisted(() => ({ props: null as ModelPanelProps | null }));
vi.mock("../../ui/model-panel/ModelPanel", () => ({
  ModelPanel: (p: ModelPanelProps) => {
    panel.props = p;
    return <div data-testid="panel" data-held={p.held ? "true" : undefined} />;
  },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../../ui/atoms", async (orig) => ({ ...(await orig<typeof import("../../ui/atoms")>()), toast }));

const { AgentModelPill } = await import("./ModelPill");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const ALL = ["low", "medium", "high", "xhigh", "max"];
const claudeList = { agent: "claude", models: [
  { id: "default", name: "Default", default: true, resolved: "claude-opus-5-5", efforts: ALL },
  { id: "opus", name: "Opus 5.5", resolved: "claude-opus-5-5", efforts: ALL },
  { id: "haiku", name: "Haiku 5.5", resolved: "claude-haiku-5-5", efforts: ["low", "high"] },
] };
const codexList = { agent: "codex", models: [
  { id: "gpt-5.5", name: "GPT-5.5", default: true, efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" },
  { id: "gpt-5.5-mini", name: "GPT-5.5-Mini", efforts: ["low", "medium", "high"], default_effort: "medium" },
] };
const agyList = { agent: "agy", models: [
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)", default: true, default_effort: "xhigh" },
] };

let host: HTMLDivElement;
let root: Root;
let calls: { method: string; url: string; body?: unknown }[];
let modesAnswer: (body: unknown) => Response;
let machine = 0;

const agent = (x: Partial<Session> = {}): Session =>
  ({ machine_id: `mac-${machine}`, session_id: "s1", title: "Ship the release notes", cwd: "/code", status: "idle", state: "idle", agent: "claude", launcher: "gateway", model: "claude-opus-5-5", effort: "high", pane_id: "w1:p1", ...x }) as Session;
const terminalCodex = (x: Partial<Session> = {}) => agent({ agent: "codex", launcher: "cx", model: "gpt-5.5", effort: "medium", ...x });

beforeEach(() => {
  machine++;
  panel.props = null;
  toast.mockClear();
  localStorage.clear();
  Object.assign(getState(), { features: ["launcher_switch", "engine_switch"], sessions: {} });
  calls = [];
  modesAnswer = () => json({ ok: true });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body });
    if (url.includes("/quota")) return json({ unsupported: true });
    if (url.includes("/models")) return json(url.includes("/cx/") ? codexList : url.includes("/agy/") ? agyList : claudeList);
    if (/\/launchers(\?|$)/.test(url)) return json({ launchers: [{ name: "claude" }, { name: "gateway" }, { name: "cx", agent: "codex" }, { name: "agy", agent: "agy" }] });
    if (url.endsWith("/modes")) return modesAnswer(body);
    return json({});
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function show(s: Session) {
  upsertSession(s);
  act(() => root.render(<AgentModelPill session={s} />));
  await flush();
}
const pill = () => host.querySelector<HTMLButtonElement>("button[data-model-pill]");
async function open() {
  await act(async () => pill()!.click());
  await act(async () => vi.dynamicImportSettled());
  await flush();
}
const modes = () => calls.filter((c) => c.url.endsWith("/modes")).map((c) => c.body);
const provider = (id: string) => panel.props!.providers.find((p: PanelProvider) => p.id === id);
const dialog = () => document.body.querySelector<HTMLElement>("[data-engine-switch-dialog]");
const buttonNamed = (name: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name)!;

describe("current-harness restriction in AgentModelPill", () => {
  it("lists only same-harness launchers in Claude, Codex, and Antigravity sessions and skips cross-harness model fetches", async () => {
    await show(agent());
    await open();
    expect(panel.props!.providers.map((p) => p.id)).toEqual(["gateway", "claude"]);
    expect(provider("cx")).toBeUndefined();
    expect(provider("agy")).toBeUndefined();
    expect(calls.some((c) => c.url.includes("/cx/models") || c.url.includes("/agy/models"))).toBe(false);
    // Same-harness launcher switch still works without asking
    expect(await act(() => panel.props!.onPick({ provider: "claude", model: "haiku" }))).toBe(true);
    expect(modes()).toEqual([{ launcher: "claude", from: "gateway", model: "haiku" }]);
    expect(dialog()).toBeNull();

    act(() => root.render(<></>));
    calls.length = 0;
    await show(agent({ session_id: "s-agy", agent: "agy", launcher: "agy", source_kind: "runtime", capabilities: { send: true, model: true }, model: "gemini-4-neon-xhigh", effort: "xhigh" }));
    await open();
    expect(panel.props!.providers.map((p) => p.id)).toEqual(["agy"]);
    expect(calls.some((c) => c.url.includes("/claude/models") || c.url.includes("/cx/models"))).toBe(false);
  });

  it("keeps an already-pending cross-harness switch visible so picking current launcher cancels it", async () => {
    const s = agent({ pending_switch: { launcher: "cx", agent: "codex", model: "gpt-5.5" } });
    await show(s);
    await open();
    expect(panel.props!.providers.map((p) => p.id)).toEqual(["gateway", "claude", "cx"]);
    expect(panel.props!.state.note).toBe(t("chat-modelpanel.engine_note"));
    expect(await act(() => panel.props!.onPick({ provider: "gateway", model: "opus", effort: "high" }))).toBe(true);
    expect(modes()).toEqual([{ launcher: "gateway", from: "gateway" }]);
    expect(getSession(s.machine_id, "s1")?.pending_switch).toBeUndefined();
  });

  it("a terminal Codex pill still opens to explain unsupported effort and hides Claude launchers", async () => {
    Object.assign(getState(), { features: ["launcher_switch"] });
    await show(terminalCodex({ session_id: "s2" }));
    expect(pill()).not.toBeNull();
    await open();
    expect(panel.props!.providers.map((p) => p.id)).toEqual(["cx"]);
    expect(provider("cx")!.models?.find((m) => m.id === "gpt-5.5")?.effortUnavailable).toBe(t("chat-modelpanel.effort_terminal"));
    expect(modes()).toEqual([]);
  });

  it.each([
    { name: "CLI alias", session: { agent: "codex-cli" }, reason: "effort_terminal" },
    { name: "history without an agent ID", session: { agent: undefined, source_kind: "codex_history", capabilities: { send: false } }, reason: "effort_read_only" },
  ])("a Codex $name keeps the actual effort and an explanation without engine switching", async ({ session, reason }) => {
    Object.assign(getState(), { features: [] });
    await show(terminalCodex({ ...session, effort: "max" }));
    expect(pill()).not.toBeNull();
    await open();
    expect(panel.props!.state.current?.effort).toBe("max");
    expect(provider("cx")!.models?.find((m) => m.id === "gpt-5.5")?.effortUnavailable).toBe(t(`chat-modelpanel.${reason}`));
    expect(modes()).toEqual([]);
  });
});

describe("EngineSwitchDialog", () => {
  it("renders title, body, skip checkbox, and reports confirm/cancel answers", async () => {
    const onAnswer = vi.fn();
    act(() => root.render(<EngineSwitchDialog open onAnswer={onAnswer} />));
    const d = dialog()!;
    const modal = d.closest('[role="dialog"]')!;
    expect(modal.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(modal.getAttribute("aria-labelledby")!)!.textContent).toBe(t("chat-modelpanel.engine_dialog_title"));
    expect(document.getElementById(modal.getAttribute("aria-describedby")!)!.textContent).toBe(t("chat-modelpanel.engine_dialog_body"));
    expect([...d.querySelectorAll("button")].map((b) => b.textContent)).toEqual([t("chat-modelpanel.engine_dialog_switch"), t("chat-modelpanel.engine_dialog_keep")]);
    act(() => d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    act(() => buttonNamed(t("chat-modelpanel.engine_dialog_switch")).click());
    expect(onAnswer).toHaveBeenCalledWith(true, true);
    onAnswer.mockClear();
    act(() => buttonNamed(t("chat-modelpanel.engine_dialog_keep")).click());
    expect(onAnswer).toHaveBeenCalledWith(false, false);
  });
});
