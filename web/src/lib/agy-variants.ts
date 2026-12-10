// Collapses Antigravity (agy / antigravity-desktop) per-thinking-level variant rows
// (e.g. gemini-4-neon-{low,medium,high,xhigh}, claude-opus-5-5-{low,medium,high})
// into one model row per base model with selectable thinking levels, matching Antigravity Desktop.
import { modelName, type AgentModel } from "./launcher-models";
import type { PanelModel } from "./model-panel";

export const AGY_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

const VARIANT_ID_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const VARIANT_NAME_RE = /\s*(?:\((?:minimal|low|medium|high|xhigh|extra\s+high|max)\)|\b(?:minimal|low|medium|high|xhigh|extra\s+high|max))\s*$/i;

export const isAgyEngine = (engine: string | undefined): boolean => engine === "agy" || engine === "antigravity-desktop";

/** Trailing thinking level encoded in an Antigravity variant model ID (`gemini-4-neon-xhigh` → `xhigh`). */
export function variantEffortOf(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return VARIANT_ID_RE.exec(id.trim())?.[2].toLowerCase();
}

function variantBaseOf(id: string): { base: string; effort: string } | undefined {
  const m = VARIANT_ID_RE.exec(id.trim());
  if (!m) return undefined;
  return { base: m[1], effort: m[2].toLowerCase() };
}

function baseLabel(first: AgentModel, base: string): string {
  const raw = modelName(first).trim();
  const stripped = raw.replace(VARIANT_NAME_RE, "").trim();
  return stripped || raw || base;
}

function effortRank(level: string): number {
  const idx = AGY_EFFORT_ORDER.indexOf(level as (typeof AGY_EFFORT_ORDER)[number]);
  return idx >= 0 ? idx : AGY_EFFORT_ORDER.length;
}

function preferredDefaultEffort(variants: { model: AgentModel; effort: string }[]): string {
  const marked = variants.find((v) => v.model.default);
  if (marked) return marked.effort;
  const high = variants.find((v) => v.effort === "high");
  if (high) return high.effort;
  return variants[0].effort;
}

/**
 * Collapse thinking-level variants that share a base ID (>= 2 variants) into a single PanelModel row
 * with `efforts` in weak→strong order and all concrete variant IDs in `aliases`. Singletons stay as-is.
 */
export function groupAgyPanelModels(models: AgentModel[], makeSingleton: (m: AgentModel) => PanelModel, context?: { currentModel?: string; contextWindow?: number }): PanelModel[] {
  const groups = new Map<string, { base: string; variants: { model: AgentModel; effort: string }[] }>();
  for (const m of models) {
    if (m.custom) continue;
    const v = variantBaseOf(m.id);
    if (!v) continue;
    const key = v.base.toLowerCase();
    const g = groups.get(key) ?? { base: v.base, variants: [] };
    g.variants.push({ model: m, effort: v.effort });
    groups.set(key, g);
  }

  const emitted = new Set<string>();
  const out: PanelModel[] = [];
  for (const m of models) {
    if (m.custom) {
      out.push(makeSingleton(m));
      continue;
    }
    const v = variantBaseOf(m.id);
    const key = v?.base.toLowerCase();
    const g = key ? groups.get(key) : undefined;
    if (!g || g.variants.length < 2) {
      out.push(makeSingleton(m));
      continue;
    }
    if (emitted.has(key!)) continue;
    emitted.add(key!);

    const sorted = [...g.variants].sort((a, b) => effortRank(a.effort) - effortRank(b.effort));
    const efforts = [...new Set(sorted.map((x) => x.effort))];
    const aliases = [...new Set(g.variants.flatMap((x) => [x.model.id, ...(x.model.aliases ?? [])]))];
    const desc = g.variants.find((x) => x.model.description)?.model.description;
    const price = g.variants.find((x) => x.model.price)?.model.price;
    const isCurrent = Boolean(context?.currentModel) && aliases.some((a) => a.toLowerCase() === context!.currentModel!.toLowerCase());
    const row: PanelModel = {
      id: g.base,
      name: baseLabel(g.variants[0].model, g.base),
      efforts,
      defaultEffort: preferredDefaultEffort(g.variants),
      aliases,
    };
    if (desc) row.description = desc;
    if (price) row.price = price;
    if (isCurrent && context?.contextWindow) row.context = context.contextWindow;
    out.push(row);
  }
  return out;
}

/**
 * If `currentModel` is a concrete variant inside a grouped base (>= 2 variants in `models`),
 * return the grouped row ID and its thinking level so `state.current` highlights that row at that level.
 */
export function currentAgyState(models: AgentModel[] | undefined, currentModel: string | undefined, sessionEffort: string | undefined): { model?: string; effort?: string } {
  if (!currentModel) return {};
  const v = variantBaseOf(currentModel);
  if (!v) return { model: currentModel, effort: sessionEffort };
  const key = v.base.toLowerCase();
  let count = 0;
  let canonicalBase = v.base;
  for (const m of models ?? []) {
    if (m.custom) continue;
    const mv = variantBaseOf(m.id);
    if (mv && mv.base.toLowerCase() === key) {
      if (count === 0) canonicalBase = mv.base;
      count++;
    }
  }
  if (count >= 2) return { model: canonicalBase, effort: v.effort };
  return { model: currentModel, effort: sessionEffort || v.effort };
}

/**
 * Resolve a grouped or concrete Antigravity pick `(id, effort)` back to the exact backend variant `AgentModel`.
 * Returns `undefined` when `models` has no matching variant (e.g. typed custom ID).
 */
export function resolveAgyVariant(models: AgentModel[] | undefined, id: string, effort: string | undefined): AgentModel | undefined {
  if (!models?.length || !id) return undefined;
  const lower = id.trim().toLowerCase();
  const parsed = variantBaseOf(id);
  const base = (parsed?.base ?? id.trim()).toLowerCase();

  // 1. Explicit effort requested: match `${base}-${effort}` directly.
  if (effort) {
    const want = `${base}-${effort.toLowerCase()}`;
    const hit = models.find((m) => m.id.toLowerCase() === want);
    if (hit) return hit;
  }

  // 2. Exact concrete ID in catalog (e.g. user/saved setup named `gemini-4-neon-xhigh` or a singleton).
  const exact = models.find((m) => m.id.toLowerCase() === lower);
  if (exact) return exact;

  // 3. Base ID picked with no effort: choose preferred default variant (default -> high -> first).
  const variants = models
    .map((m) => ({ model: m, v: variantBaseOf(m.id) }))
    .filter((x): x is { model: AgentModel; v: { base: string; effort: string } } => Boolean(x.v && x.v.base.toLowerCase() === base));
  if (!variants.length) return undefined;
  const def = preferredDefaultEffort(variants.map((x) => ({ model: x.model, effort: x.v.effort })));
  return variants.find((x) => x.v.effort === def)?.model ?? variants[0].model;
}
