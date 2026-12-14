// Keeps a scroll area at its end while the reader is there. Kept apart from
// app.tsx so the decisions are testable without a DOM.

/** What the follower reads of a scroll area. */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** How close to the end, in pixels, still counts as at the end. */
export const END_THRESHOLD = 40;

/** Subpixel rounding a scroll position may drift by without a reader moving it. */
const DRIFT = 1;

/**
 * Whether the area should follow its end. Only the reader scrolling up stops
 * it: a `scroll` event that arrives after content grew or the area shrank,
 * with `scrollTop` where the last pin left it, is not the reader leaving.
 */
export class EndFollower {
  atEnd = true;
  private lastScrollTop = 0;
  private scrollHeight = -1;
  private clientHeight = -1;

  /** Records a pin; `scrollTop` is read back after the browser clamped it. */
  pinned(scrollTop: number): void {
    this.lastScrollTop = scrollTop;
  }

  /** Follows the end again, as when the area's subject changes. */
  rearm(): void {
    this.atEnd = true;
  }

  /** Whether the area should pin to its end now: it is following and its size changed. */
  resized(area: ScrollMetrics): boolean {
    if (
      area.scrollHeight === this.scrollHeight &&
      area.clientHeight === this.clientHeight
    ) {
      return false;
    }
    this.scrollHeight = area.scrollHeight;
    this.clientHeight = area.clientHeight;
    return this.atEnd;
  }

  /** Takes a `scroll` event. */
  scrolled(area: ScrollMetrics): void {
    if (area.scrollHeight - area.scrollTop - area.clientHeight < END_THRESHOLD) {
      this.atEnd = true;
    } else if (area.scrollTop < this.lastScrollTop - DRIFT) {
      this.atEnd = false;
    }
    this.lastScrollTop = area.scrollTop;
  }
}
