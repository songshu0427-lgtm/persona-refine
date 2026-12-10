// Explicit single-owner scroll state machine and atomic scrollTop helpers for ChatView.
// Keeps layout pinning, ResizeObserver compensation, disclosure anchors, target landings,
// jump-to-bottom glides, and Collie-style tail trimming mutually exclusive so observers never fight.

export type ScrollMode =
  | "following"
  | "reading"
  | "jumping_to_end"
  | "landing_target"
  | "disclosure_anchored";

export interface ScrollWriterState {
  lastTop: number;
  programmaticWrites: number;
  lastWriteAt: number;
}

export function createScrollWriterState(initialTop = 0): ScrollWriterState {
  return { lastTop: initialTop, programmaticWrites: 0, lastWriteAt: 0 };
}

/** Single programmatic scrollTop writer: updates `lastTop` atomically with clamped `el.scrollTop`. */
export function writeScrollTop(
  el: HTMLElement,
  nextTop: number,
  state: ScrollWriterState,
  now = typeof performance !== "undefined" ? performance.now() : Date.now(),
): number {
  el.scrollTop = nextTop;
  const clamped = el.scrollTop;
  state.lastTop = clamped;
  state.programmaticWrites++;
  state.lastWriteAt = now;
  return clamped;
}

/** Only active following mode allows layout effects to snap directly to the bottom. */
export function canPinEndInLayout(mode: ScrollMode): boolean {
  return mode === "following";
}

export interface AutoLoadEarlierGuard {
  mode: ScrollMode;
  detached: boolean;
  scrollTop: number;
  hasMore: boolean;
  loadingEarlier: boolean;
  loading: boolean;
  first: boolean;
  hasPendingEarlierRead: boolean;
}

/** Preconditions for automatically paging older history when the reader scrolls near the top. */
export function canAutoLoadEarlier(args: AutoLoadEarlierGuard): boolean {
  if (args.mode === "jumping_to_end" || args.mode === "disclosure_anchored") return false;
  return !(
    args.detached ||
    args.scrollTop >= 300 ||
    !args.hasMore ||
    args.loadingEarlier ||
    args.loading ||
    args.first ||
    args.hasPendingEarlierRead
  );
}

export type ToEndStrategy = "instant" | "short_hop_glide" | "glide";

export const LONG_JUMP_VIEWPORTS = 2.5;
export const LONG_JUMP_MIN_PX = 1600;
export const SHORT_HOP_OFFSET_MAX_PX = 320;
export const SHORT_HOP_GLIDE_MAX_MS = 220;
export const SCROLLBAR_EDGE_HIT_PX = 24;

/** Collie-inspired tail trim bounds: once back at bottom, keep memory & DOM bounded while preserving smooth upward reload. */
export const CHAT_TRIM_THRESHOLD = 320;
export const CHAT_TRIM_KEEP = 160;
export const CHAT_TRIM_MIN_TURNS = 6;
export const CHAT_TRIM_MIN_OVERFLOW_PX = 900;

export interface TrimAtBottomGuard {
  mode: ScrollMode;
  itemCount: number;
  loadingEarlier: boolean;
  loading: boolean;
  searchOpen: boolean;
  hasPickedHit: boolean;
  gliding: boolean;
  nearBottom: boolean;
  /** Current scrollTop (px): trimming when little sits above the viewport would immediately re-trigger auto-load-earlier. */
  scrollTop?: number;
  clientHeight?: number;
}

export function canTrimOlderAtBottom(args: TrimAtBottomGuard): boolean {
  if (args.mode !== "following" || !args.nearBottom) return false;
  if (args.loadingEarlier || args.loading || args.searchOpen || args.hasPickedHit || args.gliding) return false;
  if (args.scrollTop !== undefined && args.scrollTop < Math.max(CHAT_TRIM_MIN_OVERFLOW_PX, args.clientHeight ?? 0)) return false;
  return args.itemCount > CHAT_TRIM_THRESHOLD;
}

/** Chooses between instant snap, short-hop glide, and normal glide based on distance and deferred content. */
export function decideToEndStrategy(args: {
  distance: number;
  clientHeight: number;
  hasDeferredBetween: boolean;
  reducedMotion: boolean;
}): ToEndStrategy {
  if (args.reducedMotion || args.distance <= 0) return "instant";
  const longThreshold = Math.max(args.clientHeight * LONG_JUMP_VIEWPORTS, LONG_JUMP_MIN_PX);
  if (args.hasDeferredBetween || args.distance > longThreshold) return "short_hop_glide";
  return "glide";
}

export interface ScrollbarPressInput {
  targetIsView: boolean;
  clientX?: number;
  rectLeft?: number;
  rectRight?: number;
  clientWidth?: number;
  offsetWidth?: number;
  dir?: string;
}

/** Distinguishes a pointer press on the scrollbar track/gutter from clicks on empty centering margins. */
export function isScrollbarTrackPress(m: ScrollbarPressInput): boolean {
  if (!m.targetIsView) return false;
  if (
    m.clientX === undefined ||
    m.rectLeft === undefined ||
    m.rectRight === undefined ||
    m.rectRight <= m.rectLeft
  ) {
    return true;
  }
  const rtl = m.dir === "rtl";
  if (m.offsetWidth !== undefined && m.clientWidth !== undefined && m.offsetWidth > m.clientWidth) {
    return rtl ? m.clientX <= m.rectRight - m.clientWidth : m.clientX >= m.rectLeft + m.clientWidth;
  }
  return rtl
    ? m.clientX <= m.rectLeft + SCROLLBAR_EDGE_HIT_PX
    : m.clientX >= m.rectRight - SCROLLBAR_EDGE_HIT_PX;
}
