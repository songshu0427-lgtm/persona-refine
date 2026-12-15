// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  writeTextFile: vi.fn(),
}));

vi.mock("./api", async (original) => {
  const mod = await original<typeof import("./api")>();
  return { ...mod, api: mocks.api };
});

vi.mock("./file-ops", async (original) => {
  const mod = await original<typeof import("./file-ops")>();
  return { ...mod, writeTextFile: mocks.writeTextFile };
});

import {
  clearSyncedDismissed,
  deleteSyncedPin,
  emptyNotebookState,
  flushNotebookSync,
  getActiveDismissedMap,
  getConvAgentsMap,
  getSyncedPins,
  mergeNotebookState,
  migrateNotebookConversation,
  parseNotebookState,
  pullNotebookState,
  recordSyncedConvAgents,
  resetNotebookSyncForTests,
  serializeNotebookState,
  setSyncedDismissed,
  upsertSyncedPin,
} from "./notebook-sync";

describe("notebook-sync", () => {
  beforeEach(() => {
    localStorage.clear();
    resetNotebookSyncForTests();
    mocks.api.mockReset();
    mocks.writeTextFile.mockReset();
  });

  it("merges dismissed tombstones, convAgents, and pin deletions with LWW semantics", () => {
    const now = Date.parse("2026-12-15T01:00:00Z");
    const mac = parseNotebookState(
      {
        version: 1,
        dismissed: { "conv-1": { "m1/a": { d: true, at: now - 5000 }, "m1/b": { d: true, at: now - 4000 } } },
        convAgents: { "conv-1": { "s-mac": now - 3000, "s-both": now - 6000 } },
        pins: {
          "conv-1": {
            "p1": { pin: { id: "p1", summary: "Mac pin", isUser: false, pinnedAt: new Date(now - 5000).toISOString() }, at: now - 5000 },
            "p2": { pin: { id: "p2", summary: "Kept pin", isUser: true, pinnedAt: new Date(now - 2000).toISOString() }, at: now - 2000 },
          },
        },
      },
      now,
    );
    const phone = parseNotebookState(
      {
        version: 1,
        dismissed: { "conv-1": { "m1/a": { d: false, at: now - 1000 } } }, // Phone restored m1/a later
        convAgents: { "conv-1": { "s-phone": now - 1000, "s-both": now - 1000 } },
        pins: {
          "conv-1": {
            "p1": { deleted: true, at: now - 1000 }, // Phone deleted p1 later
          },
        },
      },
      now,
    );

    const merged = mergeNotebookState(mac, phone, now);
    // m1/a was restored later by phone; m1/b remains dismissed
    expect(merged.dismissed["conv-1"]["m1/a"].d).toBe(false);
    expect(merged.dismissed["conv-1"]["m1/b"].d).toBe(true);
    // convAgents takes union + max timestamp
    expect(merged.convAgents["conv-1"]).toEqual({
      "s-phone": now - 1000,
      "s-both": now - 1000,
      "s-mac": now - 3000,
    });
    // p1 stays deleted (tombstone wins), p2 stays live
    expect(merged.pins["conv-1"]["p1"].deleted).toBe(true);
    expect(merged.pins["conv-1"]["p2"].pin?.summary).toBe("Kept pin");
  });

  it("migrates legacy localStorage keys and pushes them when remote state file is absent", async () => {
    const now = Date.now();
    localStorage.setItem("persona.notebook.dismissed.v1:conv-1", JSON.stringify({ "arm/s1": now - 1000 }));
    localStorage.setItem("persona.notebook.conv-agents.v1:conv-1", JSON.stringify({ "s2": now - 500 }));
    localStorage.setItem(
      "persona.notebook.pins.v1:conv-1",
      JSON.stringify([{ id: "m1", summary: "老书签", isUser: false, pinnedAt: new Date(now - 2000).toISOString() }]),
    );

    expect(getActiveDismissedMap("conv-1").has("arm/s1")).toBe(true);
    expect(getConvAgentsMap("conv-1").has("s2")).toBe(true);
    expect(getSyncedPins("conv-1").map((p) => p.summary)).toEqual(["老书签"]);

    mocks.writeTextFile.mockResolvedValue({
      path: "/home/u/.persona/assistant/tasks/.notebook-state.json",
      size: 200,
      revision: "rev-1",
      mtime: "2026-12-15T01:00:00Z",
    });

    await pullNotebookState("arm", "/home/u/.persona/assistant/tasks", { entry: null });
    await flushNotebookSync();

    expect(mocks.writeTextFile).toHaveBeenCalledTimes(1);
    const [mid, path, cwd, body, opts] = mocks.writeTextFile.mock.calls[0];
    expect(mid).toBe("arm");
    expect(path).toBe("/home/u/.persona/assistant/tasks/.notebook-state.json");
    expect(cwd).toBe("/home/u/.persona/assistant/tasks");
    expect(opts).toEqual({ create: true });
    const uploaded = JSON.parse(body);
    expect(uploaded.dismissed["conv-1"]["arm/s1"].d).toBe(true);
    expect(uploaded.convAgents["conv-1"]["s2"]).toBeGreaterThan(0);
    expect(uploaded.pins["conv-1"]["m1"].pin.summary).toBe("老书签");
  });

  it("pulls remote changes and resolves 409 file_changed conflicts by merging and retrying", async () => {
    const now = Date.now();
    const initialRemote = parseNotebookState(
      {
        version: 1,
        dismissed: {},
        convAgents: { "conv-1": { "s-from-mac": now - 3000 } },
        pins: {
          "conv-1": {
            "p-mac": { pin: { id: "p-mac", summary: "来自 Mac", isUser: false, pinnedAt: new Date(now - 3000).toISOString() }, at: now - 3000 },
          },
        },
      },
      now,
    );
    const concurrentRemote = parseNotebookState(
      {
        version: 1,
        dismissed: { "conv-1": { "arm/other": { d: true, at: now - 100 } } },
        convAgents: { "conv-1": { "s-from-mac": now - 3000, "s-concurrent": now - 100 } },
        pins: initialRemote.pins,
      },
      now,
    );

    mocks.api
      .mockResolvedValueOnce({ text: serializeNotebookState(initialRemote), revision: "rev-1" })
      .mockResolvedValueOnce({ text: serializeNotebookState(concurrentRemote), revision: "rev-2" });

    await pullNotebookState("arm", "/home/u/.persona/assistant/tasks", { entry: { mtime: "t1", size: 120 } });
    expect(getConvAgentsMap("conv-1").has("s-from-mac")).toBe(true);
    expect(getSyncedPins("conv-1").map((p) => p.id)).toEqual(["p-mac"]);

    // Local mutation on Phone while Mac concurrently updated the file
    setSyncedDismissed("conv-1", "arm/phone-hidden", true, now);
    recordSyncedConvAgents("conv-1", ["s-from-phone"], now);
    upsertSyncedPin("conv-1", { id: "p-phone", summary: "来自手机", isUser: true, pinnedAt: new Date(now).toISOString() }, now);

    mocks.writeTextFile
      .mockRejectedValueOnce(new ApiError(409, "changed", { code: "file_changed" }))
      .mockResolvedValueOnce({
        path: "/home/u/.persona/assistant/tasks/.notebook-state.json",
        size: 400,
        revision: "rev-3",
        mtime: "t3",
      });

    await flushNotebookSync();

    expect(mocks.writeTextFile).toHaveBeenCalledTimes(2);
    expect(mocks.writeTextFile.mock.calls[0][4]).toEqual({ revision: "rev-1" });
    expect(mocks.writeTextFile.mock.calls[1][4]).toEqual({ revision: "rev-2" });
    const finalUploaded = JSON.parse(mocks.writeTextFile.mock.calls[1][3]);
    // Both concurrent Mac and Phone edits are preserved!
    expect(finalUploaded.dismissed["conv-1"]["arm/other"].d).toBe(true);
    expect(finalUploaded.dismissed["conv-1"]["arm/phone-hidden"].d).toBe(true);
    expect(finalUploaded.convAgents["conv-1"]["s-concurrent"]).toBeGreaterThan(0);
    expect(finalUploaded.convAgents["conv-1"]["s-from-phone"]).toBeGreaterThan(0);
    expect(finalUploaded.pins["conv-1"]["p-mac"].pin.summary).toBe("来自 Mac");
    expect(finalUploaded.pins["conv-1"]["p-phone"].pin.summary).toBe("来自手机");

    // Local clear + delete write tombstones cleanly
    clearSyncedDismissed("conv-1", now + 100);
    deleteSyncedPin("conv-1", "p-phone", now + 100);
    expect(getActiveDismissedMap("conv-1").size).toBe(0);
    expect(getSyncedPins("conv-1").map((p) => p.id)).toEqual(["p-mac"]);
    expect(emptyNotebookState().version).toBe(1);
  });

  it("migrates convAgents and active pins cleanly to a handed-over conversation without copying deleted pins", () => {
    const now = Date.now();
    recordSyncedConvAgents("old-conv", ["agent-a", "agent-b"], now - 2000);
    upsertSyncedPin("old-conv", { id: "p-live", summary: "重要结论", isUser: false, pinnedAt: new Date(now - 2000).toISOString() }, now - 2000);
    upsertSyncedPin("old-conv", { id: "p-del", summary: "已删书签", isUser: false, pinnedAt: new Date(now - 3000).toISOString() }, now - 3000);
    deleteSyncedPin("old-conv", "p-del", now - 1000);

    const moved = migrateNotebookConversation("old-conv", "new-conv", now);
    expect(moved).toBe(true);
    expect(Array.from(getConvAgentsMap("new-conv").keys()).sort()).toEqual(["agent-a", "agent-b"]);
    expect(getSyncedPins("new-conv").map((p) => p.id)).toEqual(["p-live"]);
  });

  it("drops stale convAgents older than convAgentsClearedAt during CRDT merge while preserving newer entries and pins", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const clearedAt = now - 5000;
    const clientCache = parseNotebookState(
      {
        version: 1,
        dismissed: { "conv-1": { "arm/old": { d: true, at: now - 20_000 } } },
        convAgents: { "conv-1": { "polluted-agent": now - 10_000, "fresh-agent": now - 1000 } },
        pins: { "conv-1": { p1: { pin: { id: "p1", summary: "保留书签", isUser: false, pinnedAt: new Date(now - 20_000).toISOString() }, at: now - 20_000 } } },
      },
      now,
    );
    const serverState = parseNotebookState(
      {
        version: 1,
        convAgentsClearedAt: clearedAt,
        dismissed: {},
        convAgents: {},
        pins: {},
      },
      now,
    );
    const merged = mergeNotebookState(clientCache, serverState, now);
    expect(merged.convAgentsClearedAt).toBe(clearedAt);
    expect(merged.convAgents["conv-1"]).toEqual({ "fresh-agent": now - 1000 });
    expect(merged.dismissed["conv-1"]["arm/old"].d).toBe(true);
    expect(merged.pins["conv-1"]["p1"].pin?.summary).toBe("保留书签");
  });
});
