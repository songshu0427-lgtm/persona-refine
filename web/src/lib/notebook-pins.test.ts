// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { getPins, hasPin, pinTimeInfo, removePin, resetPinsCacheForTests, subscribePins, togglePin } from "./notebook-pins";

describe("notebook-pins", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPinsCacheForTests();
  });

  it("toggles, persists, removes, and notifies subscribers per conversation", () => {
    let notified = 0;
    const unsub = subscribePins("conv-1", () => { notified++; });

    expect(getPins("conv-1")).toHaveLength(0);
    expect(togglePin("conv-1", { id: "item#1", text: "**重要结论**：已完成修复", isUser: false, ts: "2026-12-14T10:00:00Z" })).toBe(true);
    expect(hasPin("conv-1", "item#1")).toBe(true);
    expect(getPins("conv-1")[0].summary).toBe("重要结论：已完成修复");
    expect(notified).toBe(1);

    // Reloading from localStorage preserves pins
    resetPinsCacheForTests();
    expect(getPins("conv-1")).toHaveLength(1);
    expect(getPins("conv-2")).toHaveLength(0);

    // Toggling same id removes it
    expect(togglePin("conv-1", { id: "item#1", text: "x", isUser: false })).toBe(false);
    expect(getPins("conv-1")).toHaveLength(0);
    expect(notified).toBe(2);

    togglePin("conv-1", { id: "item#2", text: "另一条", isUser: true });
    removePin("conv-1", "item#2");
    expect(getPins("conv-1")).toHaveLength(0);
    unsub();
  });

  it("groups pin timestamps into today / yesterday / week / earlier", () => {
    const now = new Date(2026, 11, 14, 18, 0, 0); // Mon Dec 14, 2026
    expect(pinTimeInfo(new Date(2026, 11, 14, 9, 5, 0).toISOString(), false, now)).toEqual({ group: "today", label: "09:05" });
    expect(pinTimeInfo(new Date(2026, 11, 13, 20, 0, 0).toISOString(), false, now)).toEqual({ group: "yesterday", label: "昨天" });
    expect(pinTimeInfo(new Date(2026, 11, 13, 20, 0, 0).toISOString(), true, now)).toEqual({ group: "yesterday", label: "20:00" });
    expect(pinTimeInfo(new Date(2026, 11, 1, 12, 0, 0).toISOString(), true, now)).toEqual({ group: "earlier", label: "12/1" });
  });
});
