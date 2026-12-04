import { useCallback, useEffect, useRef, useState } from "react";
import { api, sessionPath } from "../../lib/api";
import { baseHistoryOf, validUserInputIndex, type UserInputIndex } from "../../lib/user-input-index";

export function useRevealedInputSeq(scope: string, oldestSeq: number | undefined): { seq: number | undefined; reveal: () => void } {
  const [range, setRange] = useState<{ scope: string; oldest: number; revealed?: number } | null>(null);
  useEffect(() => {
    if (oldestSeq === undefined) return;
    setRange((previous) => {
      if (previous?.scope !== scope) return { scope, oldest: oldestSeq };
      if (oldestSeq >= previous.oldest) return previous;
      return { scope, oldest: oldestSeq, revealed: oldestSeq };
    });
  }, [scope, oldestSeq]);
  const reveal = useCallback(() => {
    if (oldestSeq === undefined) return;
    setRange((previous) => previous?.scope === scope && previous.revealed === oldestSeq ? previous : { scope, oldest: oldestSeq, revealed: oldestSeq });
  }, [scope, oldestSeq]);
  return { seq: range?.scope === scope ? range.revealed : undefined, reveal };
}

/** Separate lightweight metadata from transcript loading; never fetch older bodies for a hover or a scroll frame. */
export function useUserInputs(mid: string, sid: string, history: string | undefined, newestInput: string | undefined, enabled: boolean, reload?: () => void): UserInputIndex | null {
  const baseHistory = baseHistoryOf(history);
  const scope = `${mid}/${sid}/${baseHistory}`;
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const reloadNow = useRef(reload);
  reloadNow.current = reload;
  const [state, setState] = useState<{ scope: string; index: UserInputIndex } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const ctl = new AbortController();
    let timer: number | undefined;
    let delay = 3000;
    const load = () => void api<unknown>(`${sessionPath(mid, sid)}/items?user_inputs=1&lazy_images=1`, { signal: ctl.signal }).then((index) => {
      if (!alive || scopeNow.current !== scope) return;
      if (!validUserInputIndex(index)) throw new Error("incomplete user input index");
      if (baseHistory && index.history && baseHistoryOf(index.history) !== baseHistory) {
        // A complete scan can discover a historical rewrite outside the tail. Refresh bodies before accepting it.
        reloadNow.current?.();
        return;
      }
      setState({ scope, index });
    }).catch(() => {
      if (!alive) return;
      // Keep the loaded-only compatibility rail while an older/offline node catches up; failures remain retryable.
      timer = window.setTimeout(load, delay);
      delay = Math.min(delay * 2, 30_000);
    });
    load();
    return () => { alive = false; ctl.abort(); window.clearTimeout(timer); };
  }, [mid, sid, baseHistory, newestInput, enabled, scope]);
  return enabled && state?.scope === scope ? state.index : null;
}
