import { useEffect, useRef, useState } from "react";

/** Default grace window before a previously online machine renders offline (matches socket GRACE_MS). */
export const MACHINE_OFFLINE_GRACE_MS = 8_000;

/**
 * Holds a machine's online state steady across brief link drops:
 * - Offline on initial render stays offline immediately (no delayed initial state).
 * - Offline -> online takes effect immediately.
 * - Online -> offline waits `graceMs` before switching so transient VPN / Link hiccups do not flash offline UI.
 */
export function useStableOnline(online: boolean, graceMs = MACHINE_OFFLINE_GRACE_MS): boolean {
  const [shown, setShown] = useState(online);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (online) {
      setShown(true);
      return;
    }
    if (!shown) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setShown(false);
    }, graceMs);
    return () => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [online, shown, graceMs]);
  return online ? true : shown;
}
