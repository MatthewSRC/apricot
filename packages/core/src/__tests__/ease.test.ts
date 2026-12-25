import { describe, expect, it } from "vitest";
import { FrameEase } from "../ease";

/** Runs `seconds` of frames on a device where one takes `cost(scale)` ms, shown at the screen's next refresh. */
const run = (
  ease: FrameEase,
  cost: (scale: number) => number,
  seconds: number,
  from = 0,
  refresh = 1000 / 60,
) => {
  let now = from;
  const scales: number[] = [];
  while (now < from + seconds * 1000) {
    const interval = Math.max(1, Math.ceil(cost(ease.scale) / refresh - 1e-6)) * refresh;
    now += interval;
    ease.frame(interval, now);
    scales.push(ease.scale);
  }
  return { now, scales };
};
const perPixel = (full: number) => (scale: number) => full * scale * scale;

describe("FrameEase", () => {
  it("leaves the picture as it is where frames come on time", () => {
    const ease = new FrameEase();
    expect(new Set(run(ease, perPixel(12), 20).scales)).toEqual(new Set([1]));
    // A screen that refreshes faster too.
    expect(new Set(run(new FrameEase(), perPixel(12), 20, 0, 1000 / 120).scales)).toEqual(new Set([1]));
  });

  it("draws coarser until frames come on time, within a second", () => {
    for (const full of [20, 25, 35, 45]) {
      const ease = new FrameEase();
      const { scales } = run(ease, perPixel(full), 1.2);
      const last = scales.at(-1) ?? 1;
      expect(last).toBeLessThan(1);
      expect(perPixel(full)(last)).toBeLessThanOrEqual(1000 / 60);
    }
  });

  it("does not go back and forth: a finer picture that is too slow is tried ever more rarely", () => {
    const ease = new FrameEase();
    const { scales } = run(ease, perPixel(25), 120);
    const changes = scales.filter((scale, i) => i > 0 && scale !== scales[i - 1]).length;
    expect(changes).toBeLessThan(14);
  });

  it("draws finer again when there is room", () => {
    const ease = new FrameEase();
    const { now } = run(ease, perPixel(40), 3);
    expect(ease.scale).toBeLessThan(0.8);
    run(ease, perPixel(8), 30, now);
    expect(ease.scale).toBe(1);
  });

  it("stays fine where the pixels are not what is slow, or the screen shows only so many frames", () => {
    const ease = new FrameEase();
    // Half a minute after it gave up it may try again.
    const { scales } = run(ease, () => 32, 25);
    expect(scales.at(-1)).toBe(1);
    expect(scales.filter((scale) => scale < 1).length).toBeLessThan(scales.length / 5);
  });

  it("takes no notice of a stall, a pause, or the frames a new size costs", () => {
    const ease = new FrameEase();
    let now = 0;
    for (let i = 0; i < 600; i++) {
      const interval = i % 40 === 0 ? 120 : i % 97 === 0 ? 900 : 16.7;
      now += interval;
      expect(ease.frame(interval, now)).toBe(false);
    }
  });

  it("never draws coarser than asked", () => {
    const ease = new FrameEase({ min: 0.7 });
    const { scales } = run(ease, perPixel(60), 5);
    expect(Math.min(...scales)).toBe(0.7);
  });
});
