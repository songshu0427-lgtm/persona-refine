// Native scrollbar presentation only: never cancel scrolling or replace the browser's thumb/keyboard behavior.
import { useEffect } from "react";

export const CHAT_SCROLLBAR = { idleMs: 1000, edgeWidth: 12 } as const;

export function useChatScrollbar(scroller: HTMLDivElement | null) {
  useEffect(() => {
    if (!scroller || !globalThis.CSS?.supports?.("scrollbar-color", "transparent transparent")) return;
    let timer = 0;
    let hovered = false;
    let dragging = false;
    let visible = false;
    let lastFadeScheduled = 0;
    let cachedRect: { right: number; top: number; bottom: number; edge: number } | null = null;
    const invalidate = () => { cachedRect = null; };
    const readBounds = () => {
      if (cachedRect) return cachedRect;
      const bounds = scroller.getBoundingClientRect();
      const edge = Math.max(CHAT_SCROLLBAR.edgeWidth, scroller.offsetWidth - scroller.clientWidth);
      cachedRect = { right: bounds.right, top: bounds.top, bottom: bounds.bottom, edge };
      return cachedRect;
    };
    const show = () => {
      clearTimeout(timer);
      lastFadeScheduled = 0;
      if (!visible) {
        visible = true;
        scroller.dataset.scrollbarVisible = "true";
      }
    };
    const fade = () => {
      const now = Date.now();
      if (visible && now - lastFadeScheduled < 150) return;
      lastFadeScheduled = now;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        lastFadeScheduled = 0;
        if (!hovered && !dragging) {
          visible = false;
          delete scroller.dataset.scrollbarVisible;
        }
      }, CHAT_SCROLLBAR.idleMs);
    };
    const scroll = () => { show(); fade(); };
    const move = (event: MouseEvent) => {
      const bounds = readBounds();
      const next = event.clientX >= bounds.right - bounds.edge && event.clientX <= bounds.right
        && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
      if (next === hovered) return;
      hovered = next;
      if (hovered) show();
      else { lastFadeScheduled = 0; fade(); }
    };
    const leave = () => { hovered = false; lastFadeScheduled = 0; fade(); };
    const down = (event: MouseEvent) => {
      invalidate();
      move(event);
      if (event.button === 0 && hovered) { dragging = true; show(); }
    };
    // Native thumb drags may suppress mousemove. Recheck the release point rather than retaining stale edge hover.
    const up = (event: MouseEvent) => { dragging = false; invalidate(); move(event); lastFadeScheduled = 0; fade(); };
    const blur = () => { dragging = false; leave(); };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidate) : null;
    ro?.observe(scroller);
    scroller.dataset.chatScrollbar = "native";
    scroller.addEventListener("scroll", scroll, { passive: true });
    scroller.addEventListener("mousemove", move, { passive: true });
    scroller.addEventListener("mouseleave", leave, { passive: true });
    scroller.addEventListener("mousedown", down, { passive: true });
    window.addEventListener("mouseup", up, { passive: true });
    window.addEventListener("resize", invalidate, { passive: true });
    window.addEventListener("blur", blur);
    return () => {
      clearTimeout(timer);
      ro?.disconnect();
      scroller.removeEventListener("scroll", scroll);
      scroller.removeEventListener("mousemove", move);
      scroller.removeEventListener("mouseleave", leave);
      scroller.removeEventListener("mousedown", down);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("resize", invalidate);
      window.removeEventListener("blur", blur);
      delete scroller.dataset.chatScrollbar;
      delete scroller.dataset.scrollbarVisible;
    };
  }, [scroller]);
}
