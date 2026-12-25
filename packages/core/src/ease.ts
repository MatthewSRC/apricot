/** Shares of the full width and height the picture is drawn at, from the finest. */
const LEVELS = [1, 0.85, 0.7, 0.6, 0.5];
/** So many frames say how fast they come. The median: one that stalled for something else says nothing. */
const FRAMES = 12;
/** The first frames at another size also pay for making it. */
const SETTLE = 3;
/** Frames come too slowly past this many times the budget; and there may be room to spare under this many. */
const SLOW = 1.2;
const FAST = 1.1;
/** A finer picture is tried again after so long without a slow frame, in ms; each failed try doubles the wait. */
const RETRY_MS = 8000;
const RETRY_AT_MOST_MS = 60000;
/** Coarser did not help when it took no less than this share off: something else is slow, and it stays fine. */
const HELPS = 0.85;
/** How long it then does. */
const GIVE_UP_MS = 30000;
/** An interval this long is a pause, not a slow frame. */
const PAUSE_MS = 250;

export interface EaseOptions {
  /** The coarsest the picture may get, as a share of its width and height (default 0.5). */
  min?: number;
  /** The frames a second to keep (default 60). */
  fps?: number;
}

/**
 * How finely to draw while the camera moves, so that frames come on time on any device: a little coarser when they
 * do not, finer again when there is room. What a frame costs a phone's GPU is nearly all per pixel, so half the
 * pixels take about half the time. Feed it the time between frames; it says at what share of the full size to draw.
 */
export class FrameEase {
  private readonly levels: number[];
  private readonly budget: number;
  private level = 0;
  private readonly times: number[] = [];
  private settling = 0;
  private calmSince = -1;
  private wait = RETRY_MS;
  // Set while a finer picture is on trial.
  private trying = false;
  private until = Number.NEGATIVE_INFINITY;
  // What a frame took before the picture was made coarser.
  private before = 0;

  constructor({ min = 0.5, fps = 60 }: EaseOptions = {}) {
    this.levels = LEVELS.filter((level) => level === 1 || level >= min);
    this.budget = 1000 / fps;
  }

  /** The share of the full width and height to draw at. */
  get scale() {
    return this.levels[this.level];
  }

  /** A frame came `interval` ms after the one before, at the time `now` (ms). Returns whether the scale changed. */
  frame(interval: number, now: number): boolean {
    if (interval <= 0 || interval > PAUSE_MS) {
      this.times.length = 0;
      this.calmSince = -1;
      return false;
    }
    if (this.settling > 0) {
      this.settling--;
      return false;
    }
    this.times.push(interval);
    if (this.times.length < FRAMES) return false;
    const median = [...this.times].sort((a, b) => a - b)[FRAMES >> 1];
    this.times.length = 0;
    if (median > this.budget * SLOW) return this.slow(median, now);
    if (this.calmSince < 0) this.calmSince = now;
    if (median > this.budget * FAST || now - this.calmSince < this.wait) return false;
    this.calmSince = now;
    if (this.trying) {
      // It held for as long as it takes to be sure.
      this.trying = false;
      this.wait = RETRY_MS;
    }
    if (this.level === 0) return false;
    this.trying = true;
    return this.go(this.level - 1);
  }

  private slow(median: number, now: number) {
    this.calmSince = -1;
    if (now < this.until) return false;
    if (this.level === 0) this.before = median;
    if (this.trying) {
      this.trying = false;
      this.wait = Math.min(this.wait * 2, RETRY_AT_MOST_MS);
    }
    const last = this.levels.length - 1;
    if (this.level === last) {
      if (median < this.before * HELPS) return false;
      this.until = now + GIVE_UP_MS;
      return this.go(0);
    }
    // Far too slow: two steps at once.
    return this.go(Math.min(last, this.level + (median > this.budget * 2 ? 2 : 1)));
  }

  private go(level: number) {
    if (level === this.level) return false;
    this.level = level;
    this.settling = SETTLE;
    this.times.length = 0;
    return true;
  }
}
