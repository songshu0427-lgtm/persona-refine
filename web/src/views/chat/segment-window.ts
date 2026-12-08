// Shared bidirectional virtualization window for ChatView segments.
// Uses ONE shared mount observer + ONE shared keep-alive observer per scroller instead of one IntersectionObserver
// per segment, batches mount/unmount updates into a single rAF (zero flushSync during scroll), and caches exact
// measured heights so unmounting/remounting far-offscreen segments causes 0px scroll shift.

export interface SegmentWindowController {
  /** Subscribe a finished off-screen segment element; returns an unsubscribe cleanup. */
  observe(id: string, el: HTMLElement, initialMounted: boolean, onChange: (mounted: boolean) => void): () => void;
  /** Exact previously measured height (px), or undefined before first mount. */
  measuredHeight(id: string): number | undefined;
  /** Suppress intermediate mounts while jumping to bottom or landing a search hit. */
  setJumping(jumping: boolean): void;
  /** Clean up both shared observers and pending animation frames. */
  dispose(): void;
}

interface Entry {
  id: string;
  el: HTMLElement;
  onChange: (mounted: boolean) => void;
  mounted: boolean;
  inMountBand: boolean;
  inKeepBand: boolean;
}

/** Never unmount a segment while the user has active focus, selection, an open popover/modal, or a search highlight inside it. */
function isPinnedInDom(el: HTMLElement): boolean {
  if (el.querySelector('[aria-haspopup][aria-expanded="true"], [aria-modal="true"], [data-search-hit]')) return true;
  const active = document.activeElement;
  if (active && active !== document.body && el.contains(active)) return true;
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    if ((anchor && el.contains(anchor)) || (focus && el.contains(focus))) return true;
  }
  return false;
}

export function createSegmentWindow(
  scroller: HTMLElement | null,
  options: { mountMargin?: string; keepMargin?: string } = {},
): SegmentWindowController | null {
  if (!scroller || typeof IntersectionObserver === "undefined") return null;
  const mountMargin = options.mountMargin ?? "140% 0px";
  const keepMargin = options.keepMargin ?? "300% 0px";
  const entries = new Map<Element, Entry>();
  const heights = new Map<string, number>();
  let jumping = false;
  let flushFrame = 0;
  let disposed = false;

  const flush = () => {
    flushFrame = 0;
    if (disposed || jumping) return;
    // Strict read-before-write pass (Collie pattern): measure mounted segments that left the keep band BEFORE mutating state.
    const toMount: Entry[] = [];
    const toUnmount: Entry[] = [];
    for (const entry of entries.values()) {
      if (!entry.mounted && entry.inMountBand) {
        toMount.push(entry);
      } else if (entry.mounted && !entry.inKeepBand) {
        if (!isPinnedInDom(entry.el)) {
          const h = entry.el.offsetHeight || entry.el.getBoundingClientRect().height;
          if (h > 0) heights.set(entry.id, h);
          toUnmount.push(entry);
        }
      }
    }
    for (const entry of toMount) {
      entry.mounted = true;
      entry.onChange(true);
    }
    for (const entry of toUnmount) {
      entry.mounted = false;
      entry.onChange(false);
    }
  };

  const scheduleFlush = () => {
    if (disposed || jumping || flushFrame) return;
    if (typeof requestAnimationFrame === "function") {
      flushFrame = requestAnimationFrame(flush);
    } else {
      flush();
    }
  };

  const mountObs = new IntersectionObserver(
    (list) => {
      let dirty = false;
      for (const item of list) {
        const entry = entries.get(item.target);
        if (!entry) continue;
        if (entry.inMountBand !== item.isIntersecting) {
          entry.inMountBand = item.isIntersecting;
          dirty = true;
        }
      }
      if (dirty) scheduleFlush();
    },
    { root: scroller, rootMargin: mountMargin },
  );

  const keepObs = new IntersectionObserver(
    (list) => {
      let dirty = false;
      for (const item of list) {
        const entry = entries.get(item.target);
        if (!entry) continue;
        if (entry.inKeepBand !== item.isIntersecting) {
          entry.inKeepBand = item.isIntersecting;
          dirty = true;
        }
      }
      if (dirty) scheduleFlush();
    },
    { root: scroller, rootMargin: keepMargin },
  );

  return {
    observe(id, el, initialMounted, onChange) {
      const entry: Entry = {
        id,
        el,
        onChange,
        mounted: initialMounted,
        inMountBand: initialMounted,
        inKeepBand: initialMounted,
      };
      entries.set(el, entry);
      mountObs.observe(el);
      keepObs.observe(el);
      return () => {
        if (entry.mounted) {
          const h = el.offsetHeight || el.getBoundingClientRect().height;
          if (h > 0) heights.set(id, h);
        }
        entries.delete(el);
        mountObs.unobserve(el);
        keepObs.unobserve(el);
      };
    },
    measuredHeight(id) {
      return heights.get(id);
    },
    setJumping(next) {
      if (jumping === next) return;
      jumping = next;
      if (!jumping) scheduleFlush();
    },
    dispose() {
      disposed = true;
      if (flushFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(flushFrame);
      flushFrame = 0;
      mountObs.disconnect();
      keepObs.disconnect();
      entries.clear();
    },
  };
}
