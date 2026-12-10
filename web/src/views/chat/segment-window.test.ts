// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { canAutoLoadEarlier, canTrimOlderAtBottom, CHAT_TRIM_THRESHOLD, decideToEndStrategy, isScrollbarTrackPress } from "../../lib/chat-scroll-fsm";
import { createSegmentWindow } from "./segment-window";

class FakeIO {
  static instances: FakeIO[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(private cb: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) {
    FakeIO.instances.push(this);
  }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.disconnected = true; this.observed.clear(); }
  emit(target: Element, isIntersecting: boolean) {
    this.cb([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

describe("chat-scroll-fsm", () => {
  it("guards auto-load-earlier during jump or disclosure anchor", () => {
    const base = { mode: "reading" as const, detached: false, scrollTop: 100, hasMore: true, loadingEarlier: false, loading: false, first: false, hasPendingEarlierRead: false };
    expect(canAutoLoadEarlier(base)).toBe(true);
    expect(canAutoLoadEarlier({ ...base, mode: "jumping_to_end" })).toBe(false);
    expect(canAutoLoadEarlier({ ...base, mode: "disclosure_anchored" })).toBe(false);
    expect(canAutoLoadEarlier({ ...base, scrollTop: 320 })).toBe(false);
  });

  it("picks short-hop glide across long or deferred chats", () => {
    expect(decideToEndStrategy({ distance: 200, clientHeight: 800, hasDeferredBetween: false, reducedMotion: false })).toBe("glide");
    expect(decideToEndStrategy({ distance: 3000, clientHeight: 800, hasDeferredBetween: false, reducedMotion: false })).toBe("short_hop_glide");
    expect(decideToEndStrategy({ distance: 300, clientHeight: 800, hasDeferredBetween: true, reducedMotion: false })).toBe("short_hop_glide");
    expect(decideToEndStrategy({ distance: 3000, clientHeight: 800, hasDeferredBetween: true, reducedMotion: true })).toBe("instant");
  });

  it("distinguishes scrollbar track press from empty centering gutter clicks", () => {
    expect(isScrollbarTrackPress({ targetIsView: true, clientX: 500, rectLeft: 0, rectRight: 1000, clientWidth: 985, offsetWidth: 1000 })).toBe(false);
    expect(isScrollbarTrackPress({ targetIsView: true, clientX: 992, rectLeft: 0, rectRight: 1000, clientWidth: 985, offsetWidth: 1000 })).toBe(true);
  });

  it("only trims older history when settled at bottom in following mode with sufficient overflow", () => {
    const base = { mode: "following" as const, itemCount: CHAT_TRIM_THRESHOLD + 5, loadingEarlier: false, loading: false, searchOpen: false, hasPickedHit: false, gliding: false, nearBottom: true, scrollTop: 1200, clientHeight: 800 };
    expect(canTrimOlderAtBottom(base)).toBe(true);
    expect(canTrimOlderAtBottom({ ...base, mode: "reading" })).toBe(false);
    expect(canTrimOlderAtBottom({ ...base, searchOpen: true })).toBe(false);
    expect(canTrimOlderAtBottom({ ...base, nearBottom: false })).toBe(false);
    expect(canTrimOlderAtBottom({ ...base, itemCount: CHAT_TRIM_THRESHOLD })).toBe(false);
    expect(canTrimOlderAtBottom({ ...base, scrollTop: 200 })).toBe(false);
    expect(canTrimOlderAtBottom({ ...base, scrollTop: 950, clientHeight: 1100 })).toBe(false);
  });
});

describe("createSegmentWindow bidirectional virtualization", () => {
  it("mounts in mount band, caches exact height and unmounts outside keep band, and suppresses during jump", () => {
    FakeIO.instances = [];
    vi.stubGlobal("IntersectionObserver", FakeIO);
    let rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { rafQueue.push(cb); return rafQueue.length; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushRaf = () => {
      const q = rafQueue;
      rafQueue = [];
      for (const cb of q) cb(performance.now());
    };

    const scroller = document.createElement("div");
    const segEl = document.createElement("section");
    Object.defineProperty(segEl, "offsetHeight", { configurable: true, value: 420 });
    scroller.append(segEl);
    document.body.append(scroller);

    const win = createSegmentWindow(scroller)!;
    expect(FakeIO.instances).toHaveLength(2);
    const [mountObs, keepObs] = FakeIO.instances;
    const states: boolean[] = [];
    const unsub = win.observe("seg-1", segEl, false, (m) => states.push(m));

    // Jumping suppresses mid-flight mounting until jump settles.
    win.setJumping(true);
    mountObs.emit(segEl, true);
    keepObs.emit(segEl, true);
    flushRaf();
    expect(states).toEqual([]);

    win.setJumping(false);
    flushRaf();
    expect(states).toEqual([true]);

    // Leaving the mount band alone keeps the segment mounted (hysteresis).
    mountObs.emit(segEl, false);
    flushRaf();
    expect(states).toEqual([true]);

    // Leaving the outer keep band unmounts and caches exact height (420px).
    keepObs.emit(segEl, false);
    flushRaf();
    expect(states).toEqual([true, false]);
    expect(win.measuredHeight("seg-1")).toBe(420);

    // Re-entering mount band remounts cleanly.
    keepObs.emit(segEl, true);
    mountObs.emit(segEl, true);
    flushRaf();
    expect(states).toEqual([true, false, true]);

    unsub();
    win.dispose();
    expect(mountObs.disconnected).toBe(true);
    expect(keepObs.disconnected).toBe(true);
    scroller.remove();
    vi.unstubAllGlobals();
  });
});
