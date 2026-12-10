import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canSendStep, connectorBrand, connectorState, connectorSummary, connectorTone, deletedLine, fieldInput, githubMachineLine,
  githubScopeAdvice, isPolledStep, isStarting, listConnectors, logoutMessage,
  otherConnectors, setGitHubAuth, signInFooter, signsInHere, stepView, storesData, switchFooter, switchLabel, undescribed,
  type HubConnector,
} from "./connectors";

const conn = (status: string, extra: Partial<HubConnector> = {}): HubConnector => ({ id: "github", name: "GitHub", status, ...extra });

afterEach(() => vi.unstubAllGlobals());

describe("连接器的状态", () => {
  it("says each state and its dot; an unknown state is not 出错了", () => {
    expect(connectorState(conn("not_signed_in"))).toBe("未登录");
    expect(connectorState(conn("rate_limited"))).toBe("请求太多，暂停中");
    expect(connectorState(conn("weird"))).toBe("状态未知");
    expect(["ok", "rate_limited", "error", "no_permission", "disabled", "weird"].map((s) => connectorTone(conn(s)))).toEqual([
      "green", "orange", "red", "red", "idle", "idle",
    ]);
    expect(connectorTone(null)).toBe("idle");
  });

  it("names the account when connected, else the state", () => {
    expect(connectorSummary(conn("ok", { account: "alice" }))).toBe("alice");
    expect(connectorSummary(conn("ok"))).toBe("已连接");
    expect(connectorSummary(conn("disabled", { account: "alice" }))).toBe("已关闭");
  });

  it("tells a sign-in here from a program that has not started", () => {
    expect(signsInHere(conn("ok", { capabilities: ["status", "login"] }))).toBe(true);
    expect(signsInHere(conn("ok", { capabilities: ["status"] }))).toBe(false);
    expect(undescribed(conn("error", { capabilities: [] }))).toBe(true);
    expect(undescribed(conn("ok"))).toBe(false); // an older hub without capabilities
    expect(isStarting(conn("error", { capabilities: [], enabled: true }))).toBe(true);
    expect(isStarting(conn("disabled", { capabilities: [], enabled: false }))).toBe(false);
  });

  it("leaves mail and Feishu to their own groups", () => {
    const list = [conn("ok", { id: "lark" }), conn("ok", { id: "larkcli" }), conn("ok", { id: "mail" }), conn("ok"), conn("ok", { id: "telegram" })];
    expect(otherConnectors(list).map((c) => c.id)).toEqual(["github", "telegram"]);
    // no Lark gateway group (a hub without lark): the gateway connector is listed with the rest, but lark-cli stays in the bot group
    expect(otherConnectors(list, false).map((c) => c.id)).toEqual(["lark", "github", "telegram"]);
  });

  it("has a mark only for the connectors that have one; the rest draw the generic icon", () => {
    expect(["github", "telegram", "lark", "larkcli"].map(connectorBrand)).toEqual(["github", "telegram", "lark", "lark"]);
    // an extension's connector draws the generic icon; a plugin's id may also be an Object.prototype name
    expect(["examplechat", "example", "constructor"].map(connectorBrand)).toEqual([undefined, undefined, undefined]);
  });

  it("words a listed connector from the table and any other from its own name, never Telegram's", () => {
    const off = (id: string, name: string) => conn("disabled", { id, name, enabled: false });
    expect(switchFooter(off("telegram", "Telegram"))).toContain("私聊和群");
    expect(signInFooter(conn("not_signed_in", { id: "telegram", name: "Telegram" }))).toContain("api_id");
    // an extension's connector says its own storage words in its sign-in hint, so the footer is the generic one
    expect(signInFooter(conn("not_signed_in", { id: "examplechat", name: "示例聊天" }))).toBe("登录状态加密存在 hub 上，退出登录时删掉。");

    // not in the table: the generic wording, with the connector's own name where one is shown
    const plugin = off("example", "示例");
    expect(switchFooter(plugin)).toBe("打开后才能登录，登录后它的内容进知识库和收件箱，助手也能查。");
    expect(signInFooter(plugin)).toBe("登录状态加密存在 hub 上，退出登录时删掉。");
    expect(switchFooter({ ...plugin, enabled: true })).toContain("关掉后不再读 示例");
    for (const text of [switchFooter(plugin), signInFooter(plugin)]) expect(text).not.toMatch(/Telegram|api_id|私聊和群/);
  });

  it("says 启用 for a chat bot that stores nothing (WeChat), 同步 for one that brings data in, as the apps do", () => {
    const wechat = (enabled: boolean) => conn("ok", { id: "wechat", name: "微信", enabled, capabilities: ["status", "login"] });
    expect(storesData(wechat(true))).toBe(false);
    expect(switchLabel(wechat(true))).toBe("启用 微信");
    expect(switchFooter(wechat(true))).toBe("关掉后 微信 停下来；登录状态留着。");
    expect(switchFooter(wechat(false))).toBe("打开后才能登录。");
    for (const text of [switchFooter(wechat(true)), switchFooter(wechat(false))]) expect(text).not.toMatch(/知识库|收件箱|不再读/);

    const telegram = conn("ok", { id: "telegram", name: "Telegram", capabilities: ["status", "login", "archive", "inbox"] });
    expect(storesData(telegram)).toBe(true);
    expect(switchLabel(telegram)).toBe("同步 Telegram");
    expect(storesData(conn("ok", { capabilities: ["status", "inbox"] }))).toBe(true);
    // not described yet (a program not started, a hub from before capabilities): as before there were bots
    expect(storesData(conn("error", { capabilities: [] }))).toBe(true);
    expect(storesData(conn("ok"))).toBe(true);
    expect(switchLabel(conn("ok"))).toBe("同步 GitHub");
  });

  it("tells a sign-out that ends the remote session from one that only forgets the hub's copy", () => {
    // Telegram's log-out call ends the session at Telegram: the old wording stays, word for word
    expect(logoutMessage(conn("ok", { id: "telegram", name: "Telegram" }))).toBe(
      "hub 上存的 API 凭据和登录状态都会删掉，Telegram 那边这个设备会话也会结束。再用要重新登录。",
    );
    // An extension's app key, GitHub's device token, an unknown plugin or an Object.prototype name: nothing is ended or revoked over there
    for (const [id, name] of [["examplechat", "示例聊天"], ["github", "GitHub"], ["example", "示例"], ["constructor", "示例"]]) {
      const text = logoutMessage(conn("ok", { id, name }));
      expect(text).toContain("授权不会自动撤销");
      expect(text).not.toMatch(/会话也会结束|API 凭据|Telegram/);
    }
  });

  it("words the footers", () => {
    expect(switchFooter(conn("ok"))).toContain("关掉后不再读 GitHub");
    expect(deletedLine({ chats: 3, people: 5, inbox: 2 })).toBe("已删除：知识库里 3 个会话、5 个人，收件箱里 2 条。");
    expect(deletedLine({ chats: 1 }, false)).toBe("已删除：知识库里 1 个会话、0 个人。");
  });
});

describe("分步登录", () => {
  it("sends a step only when every field is filled in", () => {
    const p = { step: "credentials", fields: [{ name: "api_id", label: "api_id" }, { name: "api_hash", label: "api_hash", secret: true }] };
    expect(canSendStep(p, { api_id: "1" })).toBe(false);
    expect(canSendStep(p, { api_id: "1", api_hash: "  " })).toBe(false);
    expect(canSendStep(p, { api_id: "1", api_hash: "x" })).toBe(true);
    expect(canSendStep(null, {})).toBe(false);
  });

  it("draws only the steps it knows; the rest say they can't be drawn (#1693)", () => {
    const rows = ["101", "010", "101"];
    expect(stepView({ step: "credentials", fields: [{ name: "phone", label: "手机号" }] })).toBe("fields");
    expect(stepView({ kind: "device_code", user_code: "ABCD-1234" })).toBe("device_code");
    expect(stepView({ kind: "qr", url: "https://example.com/q", qr: { size: 3, rows } })).toBe("qr");
    expect(stepView({ kind: "qr", url: "https://example.com/q" })).toBe("qr_link");
    expect(stepView({ kind: "qr", qr: { size: 0, rows: [] } })).toBe("unsupported");
    expect(stepView({ kind: "qr", url: "weixin-only-content" })).toBe("unsupported");
    expect(stepView({ kind: "open_url", url: "https://example.com/auth" })).toBe("unsupported");
    expect(stepView({ kind: "device_code" })).toBe("unsupported");
    expect(stepView({ step: "wait", hint: "等一下" })).toBe("unsupported"); // no fields: "Next" could never light up
  });

  it("asks a code or a QR code again by itself, not a form or a step it can't draw", () => {
    expect(isPolledStep({ kind: "qr", step: "qr", qr: { size: 1, rows: ["1"] } })).toBe(true);
    expect(isPolledStep({ kind: "qr", step: "qr", url: "https://example.com/q" })).toBe(true);
    expect(isPolledStep({ kind: "device_code", user_code: "ABCD-1234" })).toBe(true);
    expect(isPolledStep({ kind: "qr", step: "qr" })).toBe(false);
    expect(isPolledStep({ kind: "mystery" })).toBe(false);
    expect(isPolledStep({ step: "credentials", fields: [{ name: "phone", label: "手机号" }] })).toBe(false);
    expect(isPolledStep({ kind: "qr", done: true, qr: { size: 1, rows: ["1"] } })).toBe(false);
    expect(isPolledStep(null)).toBe(false);
  });

  it("knows each field's input", () => {
    expect(fieldInput({ name: "password", label: "", secret: true }).type).toBe("password");
    expect(fieldInput({ name: "phone", label: "" }).inputMode).toBe("tel");
    expect(fieldInput({ name: "code", label: "" }).inputMode).toBe("numeric");
  });
});

describe("GitHub", () => {
  it("says each computer's gh login", () => {
    expect(githubMachineLine({ id: "a", name: "A", state: "signed_in", account: "alice" })).toBe("gh 已登录 · alice");
    expect(githubMachineLine({ id: "a", name: "A", state: "signed_in", missing: [{ scope: "repo", affects: [] }, { scope: "notifications", affects: [] }] }))
      .toBe("gh 已登录 · 少 repo、notifications 权限");
    expect(githubMachineLine({ id: "a", name: "A", state: "offline" })).toBe("离线");
    expect(githubMachineLine({ id: "a", name: "A", state: "error", error: "boom" })).toBe("读不了 gh 的登录：boom");
  });

  it("advises on missing scopes by where the token comes from", () => {
    const missing = [{ scope: "repo", affects: [] }, { scope: "notifications", affects: [] }];
    expect(githubScopeAdvice({ source: "machine", machine: "m", machines: [{ id: "m", name: "MacBook" }] }, missing)).toBe(
      "MacBook 的 gh 少了 repo、notifications 权限：在那台电脑上运行 gh auth refresh -s repo,notifications，或者改用设备码登录。",
    );
    expect(githubScopeAdvice({ source: "device", machines: [] }, missing)).toContain("设备码登录少了");
  });

  it("asks the hub with the right bodies", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("localStorage", { getItem: () => "jd_test" });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ connectors: [conn("ok")], source: "device", machines: [] }), { status: 200 });
    }));
    expect((await listConnectors(true)).map((c) => c.id)).toEqual(["github"]);
    await setGitHubAuth(null);
    await setGitHubAuth("mbp");
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/connectors?all=1", "/api/v1/connectors/github/auth", "/api/v1/connectors/github/auth"]);
    expect(calls.slice(1).map((c) => c.init.body)).toEqual(['{"source":"device"}', '{"source":"machine","machine":"mbp"}']);
  });
});
