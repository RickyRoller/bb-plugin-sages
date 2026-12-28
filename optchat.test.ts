// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  Chat,
  LINE_BYTES,
  MIGRATIONS,
  shrink,
  type Ref,
  type Summarize,
} from "./optchat.ts";

// Taelin's rollback push (rollback_state_list.js), the reference for which
// lines merge.
type States = { keep: number; state: number; older: States } | null;
function push(state: number, states: States): States {
  if (states === null) return { keep: 0, state, older: null };
  if (states.keep === 0) return { ...states, keep: 1 };
  return { keep: 0, state, older: push(states.state, states.older) };
}
function starts(states: States): number[] {
  const list: number[] = [];
  for (let at = states; at !== null; at = at.older) list.unshift(at.state);
  return list;
}

test("shrink makes exactly the merges of the rollback push", () => {
  let states: States = null;
  const view: Ref[] = [];
  for (let t = 0; t <= 20_000; t += 1) {
    states = push(t, states);
    const expected = starts(states);
    view.push([0, t]);
    shrink(
      view,
      t + 1,
      expected.length,
      () => 1,
      () => true,
    );
    assert.deepEqual(
      view.map(([l, i]) => i * 2 ** l),
      expected,
      `at t=${t}`,
    );
  }
});

function open(summarize: Summarize = async () => "sage: summary") {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return { db, chat: new Chat(db, "s1", summarize) };
}

test("short messages are their own lines and merge without a call", async () => {
  let calls = 0;
  const { chat } = open(async () => {
    calls += 1;
    return "x";
  });
  chat.append("user", "hello");
  chat.append("sage", "hi there");
  await chat.settled();
  assert.equal(calls, 0);
  assert.equal(
    chat.render(),
    "<chat>\n0+1|user: hello\n1+1|sage: hi there\n</chat>",
  );
  assert.equal(chat.zoom(0, 2), "0+1|user: hello\n1+1|sage: hi there");
  assert.equal(chat.zoom(1, 1), "sage: hi there");
  assert.throws(() => chat.zoom(1, 2), /multiple/);
});

test("a long message is compacted with the chat as context, and retried when too long", async () => {
  const conversations: string[][] = [];
  const { chat } = open(async (conversation) => {
    conversations.push([...conversation]);
    return conversation.length === 1
      ? "y".repeat(LINE_BYTES + 1)
      : "user: long";
  });
  chat.append("user", "first");
  chat.append("user", "z".repeat(2000));
  assert.match(chat.render(), /1\+1\|\(not summarized yet: zoom it\)/);
  await chat.settled();
  assert.match(chat.render(), /1\+1\|user: long/);
  assert.equal(conversations.length, 2);
  assert.match(
    conversations[0]![0]!,
    /^<chat>\n0\+1\|user: first\n<\/chat>\nCompaction: compress message 1 /,
  );
  assert.match(conversations[1]![2]!, /^Too long: your line is 513 bytes/);
});

test("the view survives a reload and stays within its budget", async () => {
  const { db, chat } = open();
  const text = "word ".repeat(200);
  for (let n = 0; n < 12_000; n += 1) {
    chat.append("user", n % 30 === 0 ? `${n} ${text}` : `short ${n}`);
    // Let the compactions run, as they do between real messages.
    if (n % 30 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const { viewBytes, messages } = chat.stats();
  assert.equal(messages, 12_000);
  assert.ok(
    viewBytes <= 128_000 + LINE_BYTES + 20,
    `view is ${viewBytes} bytes`,
  );
  const rendered = chat.render();
  const compact = chat.renderCompact();
  assert.ok(
    Buffer.byteLength(compact) <= 32_000 + LINE_BYTES + 40,
    `compact view is ${Buffer.byteLength(compact)} bytes`,
  );
  chat.dispose();
  const reloaded = new Chat(db, "s1", async () => "x");
  assert.equal(reloaded.render(), rendered);
  assert.equal(reloaded.renderCompact(), compact);
});

test("a failing compactor backs off, holds no message up, and reports it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  let fail = true;
  const { chat } = open(async () => {
    calls += 1;
    if (fail) throw new Error("No model selected");
    return "user: long";
  });
  for (let n = 0; n < 20; n += 1) chat.append("user", "z".repeat(2000));
  await chat.settled();
  const first = calls;
  assert.ok(first <= 8, `${first} calls before the first pause`);
  assert.equal(chat.stats().failing?.error, "No model selected");
  // New messages during the pause start no calls.
  chat.append("user", "z".repeat(2000));
  await chat.settled();
  assert.equal(calls, first);
  // Each try after a pause is one call, and the pause doubles.
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.equal(calls, first + 1);
  t.mock.timers.tick(59_999);
  await new Promise(setImmediate);
  assert.equal(calls, first + 1);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(calls, first + 2);
  // Once the model works, the backlog drains and the status clears.
  fail = false;
  t.mock.timers.tick(120_000);
  for (let n = 0; n < 50; n += 1) await new Promise(setImmediate);
  assert.equal(chat.stats().failing, null);
  assert.equal(chat.stats().pending, 0);
  chat.dispose();
});

test("append resyncs when another Chat instance writes to SQLite during a reload overlap", async () => {
  const { db, chat: first } = open(async () => "summary");
  first.append("user", "zero");
  // Simulate a second Chat instance initialized before an overlapping write.
  const second = new Chat(db, "s1", async () => "summary");
  first.append("work", "one from old instance");
  // Second instance had cached count=1, DB now has 2 rows (0, 1).
  const ids = second.append("user", "two from new instance");
  assert.deepEqual(ids, [2]);
  assert.equal(second.stats().messages, 3);
  assert.equal(second.zoom(1, 1), "work: one from old instance");
  assert.equal(second.zoom(2, 1), "user: two from new instance");
  assert.match(second.render(), /1\+1\|work: one from old instance/);
  assert.match(second.render(), /2\+1\|user: two from new instance/);
  first.dispose();
  second.dispose();
});

test("compaction does not throw when another instance already wrote the same node", async () => {
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const first = new Chat(db, "s1", async () => {
    await firstGate;
    return "user: from first";
  });
  first.append("user", "z".repeat(2000));
  const second = new Chat(db, "s1", async () => {
    await secondGate;
    return "user: from second";
  });
  releaseFirst();
  await first.settled();
  releaseSecond();
  await second.settled();
  assert.equal(second.stats().pending, 0);
  assert.equal(second.zoom(0, 1), `user: ${"z".repeat(2000)}`);
  first.dispose();
  second.dispose();
});
