import { t } from "../i18n";
import { agentName } from "./agent-kind";
import type { Interaction } from "./types";

export function interactionTitle(ix: Interaction): string {
  if (ix.tool_name === "ask_user") return t("lib-format.ix_persona_asks");
  const name = ix.agent && ix.agent !== "claude" ? agentName(ix.agent, ix.agent_label) : "";
  if (name && ix.kind === "question") return t("lib-format.ix_named_asks", { name });
  if (name && ix.kind === "permission") return t("lib-format.ix_named_permission", { name });
  if (ix.kind === "elicitation") return ix.elicitation?.mode === "url" ? t("lib-format.ix_elicitation_url") : t("lib-format.ix_elicitation_form");
  return { question: t("lib-format.ix_claude_asks"), plan: t("lib-format.ix_plan"), permission: t("lib-format.ix_permission"), screen: t("lib-format.ix_screen") }[ix.kind];
}

/** What an interaction card asks, in a single line. */
export function interactionAsk(ix: Interaction): string {
  const input = ix.tool_input as { description?: unknown; command?: unknown } | undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (ix.kind) {
    case "question":
      return ix.questions?.[0]?.question || ix.summary || "";
    case "permission":
      return ix.summary || str(input?.description) || str(input?.command) || ix.tool_title || ix.tool_name || "";
    case "screen":
      return ix.dialog?.question || ix.summary || "";
    case "elicitation":
      return ix.elicitation?.message?.trim() || ix.summary || "";
    default:
      return ix.summary || "";
  }
}
