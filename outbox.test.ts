// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STEER_SHOW_DELAY_MS,
  isSteeringShown,
  reconcileOutbox,
  sentPatch,
  steeredIntoShown,
  updateOutboxItem,
  visibleOutboxItems,
  type OutboxItem,
} from "./outbox.ts";

const item = (
  requestId: string,
  after: number,
  patch: Partial<OutboxItem> = {},
): OutboxItem => ({
  requestId,
  after,
  error: null,
  landed: false,
  delayed: false,
  ...patch,
});
const user = (i: number) => ({ i, kind: "user" });
const sage = (i: number) => ({ i, kind: "sage" });
const ids = (items: OutboxItem[]) => items.map((each) => each.requestId);
const running = (threadId: string | null, pending = false) => ({
  pending,
  sage: { running: threadId !== null, threadId },
});

test("a steer into the shown turn is drawn by ThreadChat", () => {
  assert.equal(steeredIntoShown(running("t1"), "t1"), true);
});

test("a send that spawned a new turn stays in the outbox", () => {
  assert.equal(steeredIntoShown(running("t2"), "t1"), false);
  assert.equal(steeredIntoShown(running("t2"), undefined), false);
});

test("a pending send stays in the outbox", () => {
  assert.equal(steeredIntoShown(running("t1", true), "t1"), false);
});

test("a send to an idle sage stays in the outbox", () => {
  assert.equal(steeredIntoShown(running(null), null), false);
});

test("steers into the shown running turn are held back 150ms", () => {
  assert.equal(STEER_SHOW_DELAY_MS, 150);
  assert.equal(isSteeringShown({ running: true, threadId: "t1" }, "t1"), true);
});

test("sends to an idle sage, or with another or no turn shown, show at once", () => {
  assert.equal(isSteeringShown({ running: false, threadId: "t1" }, "t1"), false);
  assert.equal(isSteeringShown({ running: true, threadId: null }, null), false);
  assert.equal(isSteeringShown({ running: true, threadId: "t1" }, null), false);
  assert.equal(
    isSteeringShown({ running: true, threadId: "t1" }, undefined),
    false,
  );
  assert.equal(isSteeringShown({ running: true, threadId: "t2" }, "t1"), false);
});

test("a held-back steer still sending is hidden", () => {
  const items = [item("a", 10, { delayed: true }), item("b", 10)];
  assert.deepEqual(ids(visibleOutboxItems(items, null)), ["b"]);
});

test("a steer answered as steered within the hold lands and never shows", () => {
  const items = [item("a", 10, { delayed: true })];
  const next = updateOutboxItem(items, "a", sentPatch(running("t1"), "t1"));
  assert.deepEqual(next[0], item("a", 10, { landed: true }));
  assert.deepEqual(ids(visibleOutboxItems(next, null)), []);
  // Its hold running out after it landed shows nothing either.
  const late = updateOutboxItem(next, "a", { delayed: false });
  assert.deepEqual(ids(visibleOutboxItems(late, null)), []);
});

test("a steer answered as not steered shows as sending at once", () => {
  for (const result of [running("t1", true), running("t2"), running(null)]) {
    const items = [item("a", 10, { delayed: true })];
    const next = updateOutboxItem(items, "a", sentPatch(result, "t1"));
    assert.deepEqual(next[0], item("a", 10));
    assert.deepEqual(ids(visibleOutboxItems(next, null)), ["a"]);
  }
});

test("a held-back steer's failure shows at once", () => {
  const failed = [item("a", 10, { delayed: true, error: "boom" })];
  assert.equal(visibleOutboxItems(failed, null)[0]!.error, "boom");
  const unsent = [item("a", 10, { delayed: true })];
  const shown = visibleOutboxItems(unsent, { requestId: "a", error: "gone" });
  assert.equal(shown[0]!.error, "gone");
  assert.deepEqual(
    ids(visibleOutboxItems(unsent, { requestId: "x", error: "gone" })),
    [],
  );
});

test("a held-back steer still sending when its hold runs out shows", () => {
  const items = [item("a", 10, { delayed: true })];
  const next = updateOutboxItem(items, "a", { delayed: false });
  assert.deepEqual(ids(visibleOutboxItems(next, null)), ["a"]);
});

test("a retried failure shows as sending at once", () => {
  const items = [item("a", 10, { delayed: true, error: "boom" })];
  const next = updateOutboxItem(items, "a", { error: null, delayed: false });
  const shown = visibleOutboxItems(next, null);
  assert.deepEqual(ids(shown), ["a"]);
  assert.equal(shown[0]!.error, null);
});

test("an update to a dismissed or cleared item changes nothing", () => {
  const items = [item("b", 10)];
  assert.equal(updateOutboxItem(items, "a", { delayed: false }), items);
});

test("a held-back steer is cleared by its log row within the hold", () => {
  const items = [item("a", 10, { delayed: true }), item("b", 10)];
  assert.deepEqual(ids(reconcileOutbox(items, [user(10)])), ["b"]);
});

test("a logged message clears its own item, and a refetch clears nothing more", () => {
  const items = [item("a", 10), item("b", 10)];
  const once = reconcileOutbox(items, [sage(9), user(10)]);
  assert.deepEqual(ids(once), ["b"]);
  assert.equal(once[0]!.after, 11);
  assert.equal(reconcileOutbox(once, [sage(9), user(10)]), once);
  assert.deepEqual(ids(reconcileOutbox(once, [user(10), user(11)])), []);
});

test("a landed steer's log row clears the steer, not the message after it", () => {
  // A was steered and hidden; B, sent before A was logged, is still sending.
  const items = [item("a", 10, { landed: true }), item("b", 10)];
  const next = reconcileOutbox(items, [user(10)]);
  assert.deepEqual(ids(next), ["b"]);
  assert.deepEqual(ids(reconcileOutbox(next, [user(10)])), ["b"]);
});

test("a steer followed by a failed send leaves the failure to retry", () => {
  const items = [
    item("a", 10, { landed: true }),
    item("b", 10, { error: "boom" }),
  ];
  const next = reconcileOutbox(items, [user(10)]);
  assert.deepEqual(ids(next), ["b"]);
  assert.equal(next[0]!.error, "boom");
});

test("a failed send never takes the row of a later message", () => {
  const items = [item("a", 10, { error: "boom" }), item("b", 10)];
  assert.deepEqual(ids(reconcileOutbox(items, [user(10)])), ["a"]);
});

test("a send the server marked unsent never takes a later row", () => {
  const items = [item("a", 10), item("b", 10)];
  assert.deepEqual(ids(reconcileOutbox(items, [user(10)], "a")), ["a"]);
});

test("nothing logged since a message was sent leaves it waiting", () => {
  const items = [item("a", 10)];
  assert.equal(reconcileOutbox(items, [user(8), user(9)]), items);
});
