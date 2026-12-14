// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { EndFollower, type ScrollMetrics } from "./scroll-follow.ts";

/** A scroll area that clamps `scrollTop` the way browsers do. */
class Area implements ScrollMetrics {
  private top = 0;
  constructor(
    public scrollHeight: number,
    public clientHeight: number,
  ) {}
  get scrollTop() {
    return this.top;
  }
  set scrollTop(value: number) {
    this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
  }
}

/** What ScrollToEnd does to pin: assign scrollHeight, record the clamped value. */
function pin(follower: EndFollower, area: Area) {
  area.scrollTop = area.scrollHeight;
  follower.pinned(area.scrollTop);
}

/** A mounted area pinned at its end, its size seen by the frame loop. */
function mounted() {
  const follower = new EndFollower();
  const area = new Area(2000, 500);
  follower.rearm();
  pin(follower, area);
  if (follower.resized(area)) pin(follower, area);
  follower.scrolled(area);
  return { follower, area };
}

test("a pin's clamped scroll event does not read as scrolling up", () => {
  const { follower, area } = mounted();
  assert.equal(area.scrollTop, 1500);
  follower.scrolled(area);
  assert.equal(follower.atEnd, true);
});

test("a pin's late scroll event after content grew keeps following", () => {
  const { follower, area } = mounted();
  // History resolved and pinned; briefings land before the scroll event does.
  area.scrollHeight = 2600;
  follower.scrolled(area); // scrollTop still 1500: 600px from the end.
  assert.equal(follower.atEnd, true);
  assert.equal(follower.resized(area), true);
  pin(follower, area);
  assert.equal(area.scrollTop, 2100);
});

test("the area shrinking re-pins and keeps following", () => {
  const { follower, area } = mounted();
  // EnvoyChatBar mounts above the area.
  area.clientHeight = 380;
  follower.scrolled(area);
  assert.equal(follower.atEnd, true);
  assert.equal(follower.resized(area), true);
  pin(follower, area);
  assert.equal(area.scrollTop, 1620);
});

test("no re-pin when nothing changed size", () => {
  const { follower, area } = mounted();
  assert.equal(follower.resized(area), false);
});

test("the reader scrolling up stops following, and growth does not pull them down", () => {
  const { follower, area } = mounted();
  area.scrollTop = 900;
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
  area.scrollHeight = 2400;
  assert.equal(follower.resized(area), false);
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
});

test("scrolling back within 40px of the end follows again", () => {
  const { follower, area } = mounted();
  area.scrollTop = 900;
  follower.scrolled(area);
  area.scrollTop = 1470;
  follower.scrolled(area);
  assert.equal(follower.atEnd, true);
});

test("scrolling down but short of the end does not resume following", () => {
  const { follower, area } = mounted();
  area.scrollTop = 900;
  follower.scrolled(area);
  area.scrollTop = 1200;
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
});

test("subpixel drift at the end does not stop following", () => {
  const { follower, area } = mounted();
  area.scrollHeight = 3000;
  area.scrollTop = 1499.5;
  follower.scrolled(area);
  assert.equal(follower.atEnd, true);
});

test("loading earlier messages from the top stays put", () => {
  const { follower, area } = mounted();
  area.scrollTop = 0;
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
  area.scrollHeight = 4000;
  assert.equal(follower.resized(area), false);
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
});

test("a change of subject follows the end again", () => {
  const { follower, area } = mounted();
  area.scrollTop = 200;
  follower.scrolled(area);
  assert.equal(follower.atEnd, false);
  area.scrollHeight = 2300;
  follower.rearm();
  pin(follower, area);
  follower.scrolled(area);
  assert.equal(follower.atEnd, true);
  area.scrollHeight = 2500;
  assert.equal(follower.resized(area), true);
});
