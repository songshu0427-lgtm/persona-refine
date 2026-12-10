import { describe, expect, it } from "vitest";
import { currentAgyState, groupAgyPanelModels, resolveAgyVariant } from "./agy-variants";
import type { AgentModel } from "./launcher-models";
import { sessionPanel, pickPlan } from "./session-panel";
import { assistantPanel, assistantPickOf } from "./assistant-panel";
import type { Session } from "./types";

const catalog: AgentModel[] = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", default_effort: "high", efforts: ["low", "medium", "high"] },
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", default_effort: "medium", efforts: ["low", "medium", "high"] },
  { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)", default_effort: "low", efforts: ["low", "medium", "high"] },
  { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

describe("Antigravity thinking-level variant grouping", () => {
  it("collapses Gemini and Claude thinking-level variants into one compact row per model", () => {
    const grouped = groupAgyPanelModels(catalog, (m) => ({ id: m.id, name: m.name ?? m.id, efforts: [] }));
    expect(grouped.map((m) => [m.id, m.name, m.efforts, m.defaultEffort])).toEqual([
      ["gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"], "high"],
      ["gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"], "high"],
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", [], undefined],
      ["claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"], "high"],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"], "high"],
    ]);
  });

  it("maps current concrete variant IDs to grouped row + effort and resolves picks back to concrete variant IDs", () => {
    expect(currentAgyState(catalog, "gemini-4-neon-xhigh", undefined)).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect(resolveAgyVariant(catalog, "gemini-4-neon", "xhigh")?.id).toBe("gemini-4-neon-xhigh");
    expect(resolveAgyVariant(catalog, "claude-opus-5-5", "medium")?.id).toBe("claude-opus-5-5-medium");
    expect(resolveAgyVariant(catalog, "claude-sonnet-5-5", undefined)?.id).toBe("claude-sonnet-5-5-high");
    expect(resolveAgyVariant(catalog, "gemini-4-neon-xhigh", "low")?.id).toBe("gemini-4-neon-low");
  });

  it("applies Antigravity Desktop model & effort changes without sending unsupported effort steps", () => {
    const desktop = {
      machine_id: "mac-local",
      session_id: "desktop-agy-1",
      title: "t",
      cwd: "/code",
      status: "idle",
      state: "idle",
      agent: "antigravity-desktop",
      launcher: "antigravity-desktop",
      source_kind: "runtime",
      capabilities: { send: true, model: true },
      model: "gemini-4-neon-xhigh",
    } as Session;
    const list = { agent: "antigravity-desktop", models: catalog };
    const { providers, state } = sessionPanel(desktop, [{ name: "antigravity-desktop", agent: "antigravity-desktop" }], () => ({ list }));
    expect(providers).toHaveLength(1);
    expect(providers[0].models!.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
    expect(state.current).toEqual({ provider: "antigravity-desktop", model: "gemini-4-neon", effort: "xhigh" });
    // Switching to Claude Opus at medium sends ONLY the concrete model variant (never effort).
    expect(pickPlan(desktop, { provider: "antigravity-desktop", model: "claude-opus-5-5", effort: "medium" }, () => list)).toEqual([
      { model: "claude-opus-5-5-medium" },
    ]);
    // Switching thinking level on the same base model sends the target variant model.
    expect(pickPlan(desktop, { provider: "antigravity-desktop", model: "gemini-4-neon", effort: "high" }, () => list)).toEqual([
      { model: "gemini-4-neon-high" },
    ]);
  });

  it("groups variants in a running agy assistant chat and resolves assistant picks to concrete variant IDs", () => {
    const list = { agent: "agy", models: catalog };
    const info = { launchers: [{ name: "agy", source: "runtime", agent: "agy", assistant: true }], unavailable: [] };
    const { providers, state } = assistantPanel(
      { provider: "agy", model: "gemini-4-neon-xhigh", source: "own" },
      info,
      () => ({ list }),
      { engine: "agy", running: true },
    );
    expect(providers[0].models!.map((m) => m.id)).toContain("claude-opus-5-5");
    expect(state.current).toEqual({ provider: "agy", model: "gemini-4-neon", effort: "xhigh" });
    expect(assistantPickOf({ provider: "agy", model: "claude-opus-5-5", effort: "high" }, list, state.current)).toEqual({
      launcher: "agy",
      model: "claude-opus-5-5-high",
      effort: "high",
    });
  });
});
