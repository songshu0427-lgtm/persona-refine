// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearFeedCache, FEED_CACHE_MAX_BYTES, feedCacheScope, readFeedCache, readMemoryPage, writeFeedCache, type FeedCache } from "../../lib/feed-cache";
import { getState, markConversationDeleted, type listenSession, type ItemsEvent } from "../../lib/store";
import { chooseManager, resetManagerChoice } from "../../lib/manager-choice";
import type { Item, ItemsPage } from "../../lib/types";
import { FEED_CACHE_SAVE_MS, useTranscript, type Transcript } from "./useTranscript";

interface Pending {
  path: string;
  resolve: (page: ItemsPage) => void;
  reject: (reason: Error) => void;
}
const calls: Pending[] = [];
type Listener = Parameters<typeof listenSession>[2];
let listener: Listener | undefined;
vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  api: (path: string) => new Promise((resolve, reject) => calls.push({ path, resolve, reject })),
}));
vi.mock("../../lib/store", async (original) => ({
  ...(await original<typeof import("../../lib/store")>()),
  listenSession: (_mid: string, _sid: string, next: Listener) => {
    listener = next;
    return () => { listener = undefined; };
  },
  send: () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let shown: Transcript;
let renders: { loading: boolean; ids: string[] }[];
let scope: string;
const item = (id: string, seq: number, text = id, role: Item["role"] = "assistant"): Item => ({ id, seq, role, kind: "text", text });
const saved = (patch: Partial<FeedCache> = {}): FeedCache => ({
  machineID: "m", sessionID: "main", items: [item("question", 10, "Question", "user"), item("answer", 11, "Cached answer")], hasMore: true, history: "v1", ...patch,
});
function Probe({ sid = "main", main = true, manager = "" }: { sid?: string; main?: boolean; manager?: string }) {
  shown = useTranscript("m", sid, { cache: main ? { scope, manager } : undefined });
  renders.push({ loading: shown.loading, ids: shown.items.map((row) => row.id) });
  return <div>{shown.items.map((row) => row.text).join("|")}</div>;
}
const render = (props: Parameters<typeof Probe>[0] = {}) => act(() => root.render(<Probe {...props} />));
const answer = (page: ItemsPage, index = 0) => act(async () => calls.splice(index, 1)[0].resolve(page));
const fail = () => act(async () => calls.shift()!.reject(new Error("offline")));
const push = (page: Partial<ItemsEvent>) => act(() => listener!.items!(page as ItemsEvent));
const ids = () => shown.items.map((row) => row.id);

beforeEach(() => {
  resetManagerChoice();
  Object.assign(getState(), { assistant: null });
  localStorage.clear();
  clearFeedCache();
  localStorage.setItem("persona.token", "test-credential");
  scope = feedCacheScope()!;
  calls.length = 0;
  renders = [];
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
  Object.assign(getState(), { assistant: null });
  resetManagerChoice();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("main conversation first-screen cache", () => {
  it("renders cached items synchronously while the latest page is pending", () => {
    writeFeedCache(scope, saved());
    render();
    expect(renders[0]).toEqual({ ids: ["question", "answer"], loading: false });
    expect(ids()).toEqual(["question", "answer"]);
    expect(shown.loading).toBe(false);
    expect(shown.hasMore).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("reports the first read only when the hub answered, not on the cached page", async () => {
    writeFeedCache(scope, saved());
    render();
    expect(shown.loading).toBe(false);
    expect(shown.firstRead).toBe(false);
    await answer({ items: [item("question", 10, "Question", "user"), item("answer", 11, "Cached answer")], history: "v1" });
    expect(shown.firstRead).toBe(true);
  });

  it("keeps cached content and storage after failure and while retrying", async () => {
    writeFeedCache(scope, saved());
    render();
    const before = readFeedCache(scope);
    await fail();
    expect(shown.error).toContain("offline");
    expect(shown.items[1].text).toBe("Cached answer");
    expect(readFeedCache(scope)).toEqual(before);
    act(() => shown.reload());
    expect(shown.loading).toBe(false);
    expect(shown.items[1].text).toBe("Cached answer");
    await answer({ items: [item("answer", 11, "Updated answer")], history: "v1", has_more: true });
    expect(shown.error).toBe("");
    expect(shown.items[1].text).toBe("Updated answer");
  });

  it("merges by id and keeps a newer push over an older HTTP answer", async () => {
    writeFeedCache(scope, saved());
    render();
    push({ items: [item("answer", 11, "Pushed answer"), item("live", 12)], history: "v1", to_seq: 12 });
    await answer({ items: [item("question", 10, "Updated question", "user"), item("answer", 11, "HTTP answer")], history: "v1", has_more: true, to_seq: 11 });
    expect(ids()).toEqual(["question", "answer", "live"]);
    expect(shown.items[0].text).toBe("Updated question");
    expect(shown.items[1].text).toBe("Pushed answer");
    expect(readFeedCache(scope)?.items.map((row) => row.text)).toEqual(["Updated question", "Pushed answer", "live"]);
  });

  it.each([
    { items: [item("rewritten", 1)], history: "v2", has_more: false },
    { items: [], history: "v1", has_more: false },
  ])("replaces stale cached history with an authoritative page: %j", async (page) => {
    writeFeedCache(scope, saved());
    render();
    await answer(page);
    expect(shown.items).toEqual(page.items);
    expect(readFeedCache(scope)?.items).toEqual(page.items);
  });

  it("does not persist older pages or expanded folds", async () => {
    vi.useFakeTimers();
    const fold: Item = { id: "fold", seq: 11, role: "assistant", kind: "fold", fold: { through_seq: 15, items: 4, tools: 4, thoughts: 0 } };
    render();
    await answer({ items: [item("question", 10, "Question", "user"), fold, item("answer", 16)], has_more: true, history: "v1" });
    const before = readFeedCache(scope);
    act(() => { void shown.loadEarlier(); });
    await answer({ items: [item("older", 1, "Older question", "user")], has_more: false });
    act(() => { void shown.expandFold(fold); });
    await answer({ items: [{ ...item("tool", 12), kind: "tool_use", tool_name: "Read" }] });
    expect(ids()).toEqual(["older", "question", "tool", "answer"]);
    expect(readFeedCache(scope)).toEqual(before);
    push({ items: [item("later", 17)], history: "v1", to_seq: 17 });
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS); });
    expect(readFeedCache(scope)?.items.map((row) => row.id)).toEqual(["question", "fold", "answer", "later"]);
  });

  it("does not hydrate or write a non-main conversation", async () => {
    writeFeedCache(scope, saved());
    const before = readFeedCache(scope);
    render({ main: false });
    expect(shown.items).toEqual([]);
    expect(shown.loading).toBe(true);
    await answer({ items: [item("other", 1)] });
    expect(readFeedCache(scope)).toEqual(before);
  });

  it("does not hydrate another session or manager", () => {
    writeFeedCache(scope, saved());
    render({ sid: "other" });
    expect(shown.items).toEqual([]);
    render({ sid: "main", manager: "other-manager" });
    expect(shown.items).toEqual([]);
  });

  it("drops a pending old-account response after the auth scope changes", async () => {
    writeFeedCache(scope, saved());
    render();
    clearFeedCache();
    localStorage.setItem("persona.token", "another-test-credential");
    scope = feedCacheScope()!;
    render();
    await answer({ items: [item("private-old", 1)] });
    expect(shown.items).toEqual([]);
    expect(readFeedCache(scope)).toBeNull();
    await answer({ items: [item("new-account", 1)] });
    expect(readFeedCache(scope)?.items.map((row) => row.id)).toEqual(["new-account"]);
  });

  it("does not recreate the old main cache after the store accepts a different main", async () => {
    writeFeedCache(scope, saved());
    render();
    Object.assign(getState(), { assistant: { main: "new-main", machine_id: "m", conversations: [] } });
    // The store discards this cache before notifying React; the old request can finish in between.
    const { discardFeedCache } = await import("../../lib/feed-cache");
    discardFeedCache(scope);
    await answer({ items: saved().items, history: "v1" });
    expect(readFeedCache(scope)).toBeNull();
  });

  it("does not write the old manager's feed after a manager switch", async () => {
    writeFeedCache(scope, saved());
    render();
    chooseManager("another-manager");
    const before = readFeedCache(scope);
    await answer({ items: [item("old-manager", 20)], history: "v1" });
    expect(readFeedCache(scope)).toEqual(before);
  });

  it("ignores a stale HTTP response that resolves during a rewrite push", async () => {
    writeFeedCache(scope, saved());
    render();
    await act(async () => {
      listener!.items!({ machine_id: "m", session_id: "main", items: [], history: "v2" });
      calls.shift()!.resolve({ items: saved().items, history: "v1" });
    });
    expect(shown.items).toEqual([]);
    expect(readFeedCache(scope)).toBeNull();
    await answer({ items: [item("new-history", 1)], history: "v2" });
    expect(ids()).toEqual(["new-history"]);
  });

  it("discards rewritten history before reloading, including when that reload fails", async () => {
    writeFeedCache(scope, saved());
    render();
    await answer({ items: saved().items, history: "v1", has_more: true });
    push({ items: [item("new-history", 1)], history: "v2" });
    expect(shown.items).toEqual([]);
    expect(readFeedCache(scope)).toBeNull();
    await fail();
    expect(shown.items).toEqual([]);
  });

  it("refreshes live/settled history transitions in place without blanking items or losing earlier pages", async () => {
    render();
    await answer({ items: [item("q2", 10, "Q2", "user"), item("a2", 11, "A2")], history: "agy:s:full", has_more: true });
    act(() => { void shown.loadEarlier(); });
    await answer({ items: [item("q1", 1, "Q1", "user"), item("a1", 2, "A1")], history: "agy:s:full", has_more: false });
    expect(ids()).toEqual(["q1", "a1", "q2", "a2"]);
    expect(shown.hasMore).toBe(false);

    // Live rewrite with empty reload marker must keep visible items mounted and never flash loading=true.
    push({ items: [], from_seq: 12, to_seq: 12, history: "agy:s:full:live:1:0" });
    expect(ids()).toEqual(["q1", "a1", "q2", "a2"]);
    expect(shown.loading).toBe(false);
    expect(calls).toHaveLength(1);

    // A second live tick while the first soft reload is in flight coalesces to one trailing read.
    push({ items: [], from_seq: 13, to_seq: 13, history: "agy:s:full:live:1:1" });
    push({ items: [], from_seq: 13, to_seq: 13, history: "agy:s:full:live:1:2" });
    expect(calls).toHaveLength(1);

    await answer({ items: [item("q2", 10, "Q2", "user"), item("a2", 11, "A2"), item("live-1", 12, "Thinking")], history: "agy:s:full:live:1:1", has_more: true, to_seq: 12 });
    expect(ids()).toEqual(["q1", "a1", "q2", "a2", "live-1"]);
    expect(shown.hasMore).toBe(false);
    expect(calls).toHaveLength(1); // single coalesced trailing read

    await answer({ items: [item("q2", 10, "Q2", "user"), item("a2", 11, "A2"), item("final", 13, "Done")], history: "agy:s:full", has_more: true, to_seq: 13 });
    expect(ids()).toEqual(["q1", "a1", "q2", "a2", "final"]);
    expect(shown.history).toBe("agy:s:full");
    expect(shown.hasMore).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("trimToTail never slices inside a tool-heavy turn and cuts only on real user turn boundaries", async () => {
    render();
    // 1 real user prompt followed by 40 tool_use/tool_result pairs (tool_result also has role="user").
    const heavyTurn: Item[] = [item("u1", 1, "Run long task", "user")];
    for (let i = 0; i < 40; i++) {
      const seq = 2 + i * 2;
      heavyTurn.push({ id: `tu${i}`, seq, role: "assistant", kind: "tool_use", tool_use_id: `t${i}`, tool_name: "Bash" });
      heavyTurn.push({ id: `tr${i}`, seq: seq + 1, role: "user", kind: "tool_result", tool_use_id: `t${i}`, text: "ok" });
    }
    await answer({ items: heavyTurn, history: "v1", has_more: true });
    // Even with 81 items (> keepCount 20), only 1 user turn exists: must refuse to cut mid-turn.
    let trimmed = false;
    act(() => { trimmed = Boolean(shown.trimToTail?.(20, 2)); });
    expect(trimmed).toBe(false);
    expect(shown.items[0].id).toBe("u1");

    // Prepend 3 older real turns (total 4 user turns) so trimToTail(20, 2) can safely cut on a real user turn boundary.
    const older: Item[] = [
      item("u0a", -9, "Old 1", "user"), item("a0a", -8, "Ans 1"),
      item("u0b", -7, "Old 2", "user"), item("a0b", -6, "Ans 2"),
      item("u0c", -5, "Old 3", "user"), item("a0c", -4, "Ans 3"),
    ];
    act(() => { void shown.loadEarlier(); });
    await answer({ items: older, history: "v1", has_more: false });
    expect(shown.items[0].id).toBe("u0a");

    act(() => { trimmed = Boolean(shown.trimToTail?.(20, 2)); });
    expect(trimmed).toBe(true);
    // Cut lands strictly on a real user turn boundary preserving at least the last 2 turns (u0c and u1).
    expect(shown.items[0].id).toBe("u0c");
    expect(shown.items.some((it) => it.id === "u1")).toBe(true);
    expect(shown.hasMore).toBe(true);
  });

  it("loadEarlier backs off instead of spinning when a page makes no backward progress", async () => {
    render();
    await answer({ items: [item("q2", 10, "Q2", "user")], history: "v1", has_more: true });
    act(() => { void shown.loadEarlier(); });
    expect(calls).toHaveLength(1);
    await answer({ items: [], history: "v1", has_more: true });
    // Immediate retry without waitForRetry is suppressed by backoff.
    act(() => { void shown.loadEarlier(); });
    expect(calls).toHaveLength(0);
  });

  it("drops an older page that resolves after a rewrite push but before effect cleanup", async () => {
    render();
    await answer({ items: saved().items, history: "v1", has_more: true });
    let read!: Promise<symbol | undefined>;
    act(() => { read = shown.loadEarlier(); });
    const older = calls.shift()!;
    expect(older.path).toContain("before_seq=10");

    await act(async () => {
      listener!.items!({ machine_id: "m", session_id: "main", items: [], history: "v2" });
      expect(calls).toHaveLength(0); // the replacement effect has not run
      older.resolve({ items: [item("stale-older", 5)], history: "v1", has_more: true });
      expect(await read).toBeUndefined();
    });

    expect(renders.some(({ ids }) => ids.includes("stale-older"))).toBe(false);
    await answer({ items: [item("replacement", 1)], history: "v2" });
    expect(ids()).toEqual(["replacement"]);
    expect(shown.loadingEarlier).toBe(false);
  });

  it("discards a rewrite reported by an older page before the replacement read fails", async () => {
    writeFeedCache(scope, saved());
    render();
    await answer({ items: saved().items, history: "v1", has_more: true });
    act(() => { void shown.loadEarlier(); });
    expect(calls[0].path).toContain("before_seq=10");
    await answer({ items: [item("older-v2", 1)], history: "v2", has_more: true });
    expect(shown.items).toEqual([]);
    expect(readFeedCache(scope)).toBeNull();
    await fail();
    expect(shown.items).toEqual([]);
    expect(readFeedCache(scope)).toBeNull();
  });

  it("saves a multi-page gap fill only after the continuation closes", async () => {
    vi.useFakeTimers();
    render();
    await answer({ items: [item("u100", 100, "u100", "user")], history: "v1", to_seq: 100 });
    push({ items: [item("u150", 150, "u150", "user")], history: "v1", from_seq: 150, to_seq: 150 });
    await act(async () => { vi.advanceTimersByTime(1600); await Promise.resolve(); });
    expect(calls[0].path).toContain("after_seq=100");
    await answer({
      items: [item("u110", 110, "u110", "user"), item("u111", 111, "u111", "user")],
      history: "v1", to_seq: 111, more_after: true,
    });
    expect(calls[0].path).toContain("after_seq=111");
    expect(readFeedCache(scope)?.items.map((row) => row.id)).toEqual(["u100"]);

    calls.shift(); // leave the continuation unanswered while the chat remounts
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    renders = [];
    render();
    await answer({
      items: [item("u140", 140, "u140", "user"), item("u141", 141, "u141"), item("u150", 150, "u150", "user")],
      history: "v1", to_seq: 150, has_more: true,
    });
    expect(ids()).toEqual(["u140", "u141", "u150"]);
    act(() => { void shown.loadEarlier(); });
    expect(calls[0].path).toContain("before_seq=140");
  });

  it("coalesces rapid WS item pushes into one deferred write and schedules via requestIdleCallback when available", async () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    setItemSpy.mockClear();

    for (let seq = 12; seq <= 21; seq++) {
      push({ items: [item(`live-${seq}`, seq)], history: "v1", from_seq: seq - 1, to_seq: seq });
    }
    expect(setItemSpy).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS - 1); });
    expect(setItemSpy).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readFeedCache(scope)?.items.at(-1)?.id).toBe("live-21");

    // When requestIdleCallback is available, the timer hands off serialization to an idle slot.
    setItemSpy.mockClear();
    const idleCallbacks: IdleRequestCallback[] = [];
    const origRic = window.requestIdleCallback;
    const origCic = window.cancelIdleCallback;
    window.requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    }) as typeof window.requestIdleCallback;
    window.cancelIdleCallback = vi.fn();
    try {
      push({ items: [item("idle-22", 22)], history: "v1", from_seq: 21, to_seq: 22 });
      push({ items: [item("idle-23", 23)], history: "v1", from_seq: 22, to_seq: 23 });
      act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS); });
      expect(window.requestIdleCallback).toHaveBeenCalledTimes(1);
      expect(setItemSpy).not.toHaveBeenCalled();
      act(() => { idleCallbacks[0]({ didTimeout: false, timeRemaining: () => 50 }); });
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(readFeedCache(scope)?.items.at(-1)?.id).toBe("idle-23");
    } finally {
      window.requestIdleCallback = origRic;
      window.cancelIdleCallback = origCic;
    }
  });

  it("flushes pending live writes on hidden tab, pagehide and unmount without duplicate writes", async () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    setItemSpy.mockClear();

    push({ items: [item("hide-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    const visSpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readFeedCache(scope)?.items.at(-1)?.id).toBe("hide-12");
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    visSpy.mockReturnValue("visible");

    push({ items: [item("pagehide-13", 13)], history: "v1", from_seq: 12, to_seq: 13 });
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(setItemSpy).toHaveBeenCalledTimes(2);
    expect(readFeedCache(scope)?.items.at(-1)?.id).toBe("pagehide-13");

    push({ items: [item("unmount-14", 14)], history: "v1", from_seq: 13, to_seq: 14 });
    act(() => root.unmount());
    expect(setItemSpy).toHaveBeenCalledTimes(3);
    expect(readFeedCache(scope)?.items.at(-1)?.id).toBe("unmount-14");
    root = createRoot(document.createElement("div"));
  });

  it("cancels pending deferred writes on rewrite, gap, deletion, logout, manager switch and main change", async () => {
    vi.useFakeTimers();
    // 1) Rewrite cancels pending write and keeps discarded cache empty.
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    push({ items: [item("pending-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    push({ items: [], history: "v2" });
    expect(readFeedCache(scope)).toBeNull();
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(readFeedCache(scope)).toBeNull();
    await answer({ items: [item("v2-1", 1)], history: "v2", to_seq: 1 });

    // 2) Gap cancels an already-pending write so items after a hole are never persisted before gap fill.
    push({ items: [item("v2-2", 2)], history: "v2", from_seq: 1, to_seq: 2 });
    push({ items: [item("v2-50", 50)], history: "v2", from_seq: 50, to_seq: 50 });
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS); });
    expect(readFeedCache(scope)?.items.map((row) => row.id)).toEqual(["v2-1"]);

    // 3) Manager switch prevents pending flush on unmount from overwriting storage.
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    const beforeSwitch = readFeedCache(scope);
    push({ items: [item("old-mgr-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    chooseManager("other-manager");
    act(() => root.unmount());
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(readFeedCache(scope)).toEqual(beforeSwitch);

    // 4) Store switching to a new main prevents pending flush from recreating discarded cache.
    resetManagerChoice();
    root = createRoot(document.createElement("div"));
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    push({ items: [item("old-main-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    Object.assign(getState(), { assistant: { main: "new-main", machine_id: "m", conversations: [] } });
    const { discardFeedCache } = await import("../../lib/feed-cache");
    discardFeedCache(scope);
    act(() => root.unmount());
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(readFeedCache(scope)).toBeNull();

    // 5) Logout / credential change prevents old pending write from persisting.
    Object.assign(getState(), { assistant: null });
    root = createRoot(document.createElement("div"));
    render();
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    push({ items: [item("secret-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    clearFeedCache();
    localStorage.setItem("persona.token", "another-credential");
    const nextScope = feedCacheScope()!;
    act(() => root.unmount());
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(readFeedCache(nextScope)).toBeNull();

    // 6) Conversation deletion cancels pending write and keeps storage empty.
    clearFeedCache();
    localStorage.setItem("persona.token", "test-credential");
    scope = feedCacheScope()!;
    root = createRoot(document.createElement("div"));
    render({ sid: "deletable-main" });
    await answer({ items: saved().items, history: "v1", to_seq: 11 });
    push({ items: [item("del-12", 12)], history: "v1", from_seq: 11, to_seq: 12 });
    act(() => { markConversationDeleted("m", "deletable-main"); });
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(readFeedCache(scope)).toBeNull();
  });

  it("avoids repeated serialization and removeItem calls across pushes in an oversized main conversation", async () => {
    vi.useFakeTimers();
    writeFeedCache(scope, saved());
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    render();
    await answer({
      items: [item("q1", 1, "Question", "user"), item("big", 2, "x".repeat(FEED_CACHE_MAX_BYTES + 4096))],
      history: "v1",
      to_seq: 2,
    });
    expect(readFeedCache(scope)).toBeNull();
    expect(removeSpy).toHaveBeenCalledTimes(1);

    removeSpy.mockClear();
    stringifySpy.mockClear();
    for (let seq = 3; seq <= 12; seq++) {
      push({ items: [item(`step-${seq}`, seq, `Step ${seq}`)], history: "v1", from_seq: seq - 1, to_seq: seq });
    }
    act(() => { vi.advanceTimersByTime(FEED_CACHE_SAVE_MS * 2); });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(stringifySpy.mock.calls.filter(([, replacer]) => typeof replacer === "function")).toHaveLength(0);
  });
});

describe("other chats' memory cache", () => {
  const page = { items: [item("question", 10, "Question", "user"), item("answer", 11, "Answer")], has_more: true, history: "v1", to_seq: 11 };
  const reopen = () => {
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    renders = [];
    render({ sid: "agent", main: false });
  };
  const readOnce = async () => {
    render({ sid: "agent", main: false });
    await answer(page);
  };

  it("shows a chat read before at once, then refreshes it in the background", async () => {
    await readOnce();
    reopen();
    expect(renders[0]).toEqual({ ids: ["question", "answer"], loading: false });
    expect(shown.hasMore).toBe(true);
    expect(calls).toHaveLength(1);
    await answer({ ...page, items: [item("answer", 11, "Fresh answer"), item("next", 12)], to_seq: 12 });
    expect(ids()).toEqual(["question", "answer", "next"]);
    expect(shown.items[1].text).toBe("Fresh answer");
    expect(readMemoryPage(scope, "m", "agent")?.items.map((row) => row.id)).toEqual(["question", "answer", "next"]);
    expect(readFeedCache(scope)).toBeNull();
  });

  it("keeps the page through a failed read", async () => {
    await readOnce();
    reopen();
    await fail();
    expect(ids()).toEqual(["question", "answer"]);
    expect(shown.loading).toBe(false);
    expect(shown.error).toContain("offline");
  });

  it("merges live pushes over the page and remembers them", async () => {
    await readOnce();
    push({ items: [item("live", 12)], history: "v1", to_seq: 12 });
    reopen();
    expect(ids()).toEqual(["question", "answer", "live"]);
  });

  it("does not show a page across a hole in the transcript", async () => {
    await readOnce();
    reopen();
    await answer({ items: [item("q2", 40, "Later question", "user"), item("a2", 41)], has_more: true, history: "v1", to_seq: 41 });
    expect(ids()).toEqual(["q2", "a2"]);
    expect(shown.hasMore).toBe(true);
  });

  it("lets a fold of the refreshed page stand for raw work the page held", async () => {
    await readOnce();
    const step: Item = { id: "tool", seq: 12, role: "assistant", kind: "tool_use", tool_use_id: "t1" };
    push({ items: [step], history: "v1", to_seq: 12 }); // still running when the reader left
    reopen();
    expect(ids()).toEqual(["question", "answer", "tool"]);
    const fold: Item = { id: "fold:tool", seq: 12, role: "assistant", kind: "fold", fold: { items: 9, tools: 4, thoughts: 1, through_seq: 20 } };
    await answer({ items: [item("question", 10, "Question", "user"), item("answer", 11), fold, item("done", 21)], has_more: true, history: "v1", to_seq: 21 });
    expect(ids()).toEqual(["question", "answer", "fold:tool", "done"]);
  });

  it("drops an older page still on its way when the refresh leaves a hole", async () => {
    await readOnce();
    reopen();
    await act(async () => { void shown.loadEarlier(); await Promise.resolve(); });
    expect(shown.loadingEarlier).toBe(true);
    await answer({ items: [item("q2", 40, "Later question", "user"), item("a2", 41)], has_more: true, history: "v1", to_seq: 41 });
    expect(shown.loadingEarlier).toBe(false);
    await answer({ items: [item("older", 5, "Older", "user")], has_more: false });
    expect(ids()).toEqual(["q2", "a2"]);
    expect(shown.hasMore).toBe(true);
  });

  it("does not remember a push that lost the items before it", async () => {
    await readOnce();
    push({ items: [item("after-gap", 50)], history: "v1", from_seq: 30, to_seq: 50 });
    expect(ids()).toContain("after-gap");
    reopen();
    expect(ids()).toEqual(["question", "answer"]);
  });

  it("forgets a page whose transcript was rewritten", async () => {
    await readOnce();
    push({ items: [], history: "v2" });
    expect(readMemoryPage(scope, "m", "agent")).toBeNull();
  });
});

describe("recovering from a failed first read", () => {
  it("takes has_more from the replay, so older history can still load", async () => {
    render({ sid: "agent", main: false });
    await fail();
    expect(shown.hasMore).toBe(false);
    push({ items: [item("question", 10, "Question", "user")], history: "v1", to_seq: 10, backlog: true, has_more: true });
    expect(shown.hasMore).toBe(true);
    expect(shown.error).toBe("");
    act(() => { void shown.loadEarlier(); });
    expect(calls[0].path).toContain("before_seq=10");
  });

  it("does not join a cached page to a replay that starts after it", async () => {
    writeFeedCache(scope, saved());
    render();
    await fail();
    push({ items: [item("later", 30)], history: "v1", to_seq: 30, backlog: true, has_more: true });
    expect(ids()).toEqual(["later"]);
  });
});
