import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Chat, MIGRATIONS } from "./optchat.ts";
import {
  briefingDataSchema,
  briefingsInWindow,
  briefingToolInputSchema,
  foldTranscript,
  resolveProgress,
  type TranscriptMessage,
} from "./briefing-contract.ts";
import {
  BRIEFING_MIGRATIONS,
  BriefingStore,
  formatBriefingBody,
  formatBriefingReceipt,
} from "./briefings.ts";

function setupDb() {
  const db = new Database(":memory:");
  for (const statement of [...MIGRATIONS, ...BRIEFING_MIGRATIONS]) {
    db.exec(statement);
  }
  const chat = new Chat(db, "sage-1", async () => "summary");
  const store = new BriefingStore(db);
  return { db, chat, store };
}

test("create and update briefing pulls updatedI forward and rolls prior work/sage messages", () => {
  const { chat, store } = setupDb();
  try {
    const [m0] = chat.append("user", "Run all three lanes");
    const [m1] = chat.append("work", "[lane wallet] report (thread thr_w1): done");
    const [m2] = chat.append("sage", "Wallet lane finished.");
    const first = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Trade notes rollout",
        status: "working",
        items: [
          { name: "wallet", status: "done", summary: "PR #101 ready", threadId: "thr_w1" },
          { name: "backend", status: "working", summary: "Writing tests", threadId: "thr_b1" },
        ],
      }),
      turnStart: m1!,
      messageCount: chat.stats().messages,
      now: "2026-12-04T10:00:00.000Z",
    });

    assert.equal(first.created, true);
    assert.equal(first.briefing.anchorI, m1);
    assert.equal(first.briefing.updatedI, m2);
    assert.equal(first.briefing.updateCount, 1);
    assert.deepEqual(first.briefing.rolledMessageIds, []);

    const [m3] = chat.append("work", "[lane backend] report (thread thr_b1): done");
    const [m4] = chat.append("sage", "Updated card.");
    const updated = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        id: first.briefing.id,
        title: "Trade notes rollout",
        status: "ready",
        items: [
          { name: "wallet", status: "done", summary: "PR #101 ready", threadId: "thr_w1" },
          { name: "backend", status: "done", summary: "PR #202 ready", threadId: "thr_b1" },
        ],
        checks: [
          { name: "typecheck", status: "pass" },
          { name: "tests", status: "pass", detail: "64/64 green" },
        ],
      }),
      turnStart: m3!,
      messageCount: chat.stats().messages,
      now: "2026-12-04T10:05:00.000Z",
    });

    assert.equal(updated.created, false);
    assert.equal(updated.briefing.id, first.briefing.id);
    assert.equal(updated.briefing.anchorI, m1);
    assert.equal(updated.briefing.updatedI, m4);
    assert.equal(updated.briefing.updateCount, 2);
    // Rolls prior work reports (m1, m3) and prior sage turn (m2), keeps user m0 and current turn's sage m4.
    assert.deepEqual(updated.briefing.rolledMessageIds, [m1, m2, m3]);
    assert.ok(!updated.briefing.rolledMessageIds.includes(m0!));
    assert.ok(!updated.briefing.rolledMessageIds.includes(m4!));

    const withHistory = store.listWithHistory("sage-1");
    assert.equal(withHistory.length, 1);
    assert.deepEqual(
      withHistory[0]!.rolledMessages.map((msg) => msg.i),
      [m1, m2, m3],
    );
  } finally {
    chat.dispose();
  }
});

test("advanceTo bumps updatedI monotonically and never moves backward", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "Status?");
    const { briefing } = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Single-turn report",
        status: "ready",
        summary: "Added briefings table",
      }),
      turnStart: 0,
      messageCount: chat.stats().messages,
    });
    assert.equal(briefing.updatedI, 0);

    store.advanceTo("sage-1", briefing.id, 3);
    assert.equal(store.get("sage-1", briefing.id)?.updatedI, 3);

    store.advanceTo("sage-1", briefing.id, 1);
    assert.equal(store.get("sage-1", briefing.id)?.updatedI, 3);
  } finally {
    chat.dispose();
  }
});

test("updating an unknown briefing id throws a helpful error listing recent ids", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "Start");
    const { briefing } = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Existing",
        status: "working",
      }),
      turnStart: 0,
      messageCount: chat.stats().messages,
    });

    assert.throws(
      () =>
        store.upsert({
          sageId: "sage-1",
          input: briefingToolInputSchema.parse({
            id: "bf_missing",
            title: "Oops",
            status: "working",
          }),
          turnStart: 0,
          messageCount: chat.stats().messages,
        }),
      new RegExp(briefing.id),
    );
  } finally {
    chat.dispose();
  }
});

test("turnContext reports read watermark and flags unread vs read briefings", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "Kick off");
    chat.append("work", "[lane a] report (thread thr_a): done");
    const { briefing } = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Rollout tracker",
        status: "working",
      }),
      turnStart: 1,
      messageCount: chat.stats().messages,
    });

    const unreadCtx = store.turnContext("sage-1", 0, chat.stats().messages);
    assert.ok(unreadCtx !== null);
    assert.match(unreadCtx, /last read through message 0 \(1 unread update since\)/);
    assert.match(unreadCtx, new RegExp(`${briefing.id}.*UNREAD`));

    const readCtx = store.turnContext("sage-1", 1, chat.stats().messages);
    assert.ok(readCtx !== null);
    assert.match(readCtx, /read up to message 1/);
    assert.match(readCtx, new RegExp(`${briefing.id}.*, read\\)`));
    assert.doesNotMatch(readCtx, /UNREAD/);
  } finally {
    chat.dispose();
  }
});

test("turnContext includes summary, needsYou, workstreams, and checks for recent briefings", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "Run stage 1");
    const older = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Stage 1",
        status: "ready",
        summary: "Completed stage 1 baseline.",
        needsYou: ["Confirm stage 1 sign-off"],
        items: [{ name: "Stage 1 build", status: "done", summary: "Compiled cleanly" }],
      }),
      turnStart: 0,
      messageCount: chat.stats().messages,
      now: "2026-12-04T10:00:00.000Z",
    });

    chat.append("user", "Run stage 2");
    const latest = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Stage 2 PASS",
        status: "ready",
        summary: "Stage 2 merged on main rev 180.",
        needsYou: [
          "Pick Stage 3 track: (A) Look-dev or (B) RBAN cloak",
          "Optional: run Linux playtest",
        ],
        items: [
          { name: "Mutable harness", status: "done", summary: "Merged rev 180" },
          { name: "UE5 packaging", status: "working", summary: "Running shaders" },
        ],
        checks: [
          { name: "typecheck", status: "pass" },
          { name: "smoke", status: "fail", detail: "1 timeout" },
        ],
      }),
      turnStart: 1,
      messageCount: chat.stats().messages,
      now: "2026-12-04T10:05:00.000Z",
    });

    const ctx = store.turnContext("sage-1", 1, chat.stats().messages);
    assert.ok(ctx !== null);
    // Latest briefing includes full details (summary, needsYou, workstreams, checks).
    assert.match(ctx, new RegExp(latest.briefing.id));
    assert.match(ctx, /Summary: Stage 2 merged on main rev 180\./);
    assert.match(ctx, /Pick Stage 3 track: \(A\) Look-dev or \(B\) RBAN cloak/);
    assert.match(ctx, /Optional: run Linux playtest/);
    assert.match(ctx, /- \[done\] Mutable harness: Merged rev 180/);
    assert.match(ctx, /- \[working\] UE5 packaging: Running shaders/);
    assert.match(ctx, /Checks: 1 pass, 1 fail \(smoke: 1 timeout\)/);

    // Older read briefing keeps summary + needsYou, omits workstreams/checks.
    assert.match(ctx, new RegExp(older.briefing.id));
    assert.match(ctx, /Summary: Completed stage 1 baseline\./);
    assert.match(ctx, /Confirm stage 1 sign-off/);
    assert.doesNotMatch(ctx, /Stage 1 build/);

    // Tool receipt includes the briefing body so chat memory + sage_zoom retain it.
    const receipt = formatBriefingReceipt(latest.briefing, true);
    assert.match(receipt, /Briefing "Stage 2 PASS"/);
    assert.match(receipt, /Pick Stage 3 track: \(A\) Look-dev or \(B\) RBAN cloak/);
    assert.match(receipt, /- \[done\] Mutable harness: Merged rev 180/);
    assert.match(receipt, /Checks: 1 pass, 1 fail \(smoke: 1 timeout\)/);

    const compactOnly = formatBriefingBody(older.briefing.data, { detailed: false });
    assert.ok(compactOnly.some((line) => line.includes("Confirm stage 1 sign-off")));
    assert.ok(!compactOnly.some((line) => line.includes("Stage 1 build")));
  } finally {
    chat.dispose();
  }
});

test("foldTranscript hides rolled work/sage messages and preserves user messages", () => {
  const messages: TranscriptMessage[] = [
    { i: 0, kind: "user", text: "Kick off", date: "2026-12-04T10:00:00Z" },
    { i: 1, kind: "work", text: "[lane a] report (thread thr_a): done", date: "2026-12-04T10:01:00Z" },
    { i: 2, kind: "sage", text: "Lane A finished.", date: "2026-12-04T10:01:05Z" },
    { i: 3, kind: "work", text: "[lane b] report (thread thr_b): done", date: "2026-12-04T10:02:00Z" },
    { i: 4, kind: "sage", text: "All lanes ready.", date: "2026-12-04T10:02:05Z" },
  ];

  const briefing = {
    id: "bf_abc",
    sageId: "sage-1",
    anchorI: 1,
    updatedI: 4,
    updateCount: 2,
    rolledMessageIds: [0, 1, 2, 3], // Even if 0 (user) were listed, user stays inline.
    data: briefingDataSchema.parse({
      title: "Multi-lane summary",
      status: "ready",
      items: [
        { name: "lane a", status: "done" },
        { name: "lane b", status: "done" },
      ],
    }),
    createdAt: "2026-12-04T10:01:05Z",
    updatedAt: "2026-12-04T10:02:05Z",
  };

  const entries = foldTranscript(messages, [briefing]);
  assert.deepEqual(
    entries.map((entry) =>
      entry.kind === "message" ? `msg:${entry.message.i}` : `bf:${entry.briefing.id}`,
    ),
    ["msg:0", "msg:4", "bf:bf_abc"],
  );

  const cardEntry = entries[2];
  assert.equal(cardEntry?.kind, "briefing");
  if (cardEntry?.kind === "briefing") {
    assert.deepEqual(
      cardEntry.rolledMessages.map((msg) => msg.i),
      [1, 2, 3],
    );
  }
});

test("resolveProgress prefers explicit progress and falls back to items", () => {
  const fromItems = resolveProgress(
    briefingDataSchema.parse({
      title: "Lanes",
      status: "working",
      items: [
        { name: "a", status: "done" },
        { name: "b", status: "working" },
        { name: "c", status: "done" },
      ],
    }),
  );
  assert.deepEqual(fromItems, { done: 2, total: 3, percent: 67, label: null });

  const explicit = resolveProgress(
    briefingDataSchema.parse({
      title: "Migration",
      status: "working",
      progress: { done: 4, total: 5, label: "shards" },
      items: [{ name: "a", status: "working" }],
    }),
  );
  assert.deepEqual(explicit, { done: 4, total: 5, percent: 80, label: "shards" });

  const none = resolveProgress(
    briefingDataSchema.parse({
      title: "Single change",
      status: "ready",
      summary: "Updated README",
    }),
  );
  assert.equal(none, null);

  // Legacy persisted briefings containing a `changes` field still parse cleanly.
  const legacy = briefingDataSchema.parse({
    title: "Legacy card",
    status: "ready",
    changes: ["Old changelog bullet"],
  });
  assert.equal("changes" in legacy, false);
});

test("deleteForSage clears only that sage's briefings", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "hi");
    store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({ title: "One", status: "ready" }),
      turnStart: 0,
      messageCount: 1,
    });
    store.upsert({
      sageId: "sage-2",
      input: briefingToolInputSchema.parse({ title: "Two", status: "ready" }),
      turnStart: 0,
      messageCount: 1,
    });

    store.deleteForSage("sage-1");
    assert.equal(store.list("sage-1").length, 0);
    assert.equal(store.list("sage-2").length, 1);
  } finally {
    chat.dispose();
  }
});

test("updating a briefing preserves existing media when omitted and replaces it when provided", () => {
  const { chat, store } = setupDb();
  try {
    chat.append("user", "Validate build");
    const shot1 = {
      id: "0123456789abcdef.png",
      kind: "image" as const,
      mimeType: "image/png",
      filename: "home.png",
      caption: "Home screen",
      sourcePath: "/tmp/home.png",
    };
    const video1 = {
      id: "fedcba9876543210.mp4",
      kind: "video" as const,
      mimeType: "video/mp4",
      filename: "flow.mp4",
      caption: "Flow recording",
      sourcePath: "/tmp/flow.mp4",
    };

    const created = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Validation",
        status: "working",
      }),
      media: [shot1],
      turnStart: 0,
      messageCount: 1,
    });
    assert.deepEqual(created.briefing.data.media, [shot1]);

    const kept = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        id: created.briefing.id,
        title: "Validation",
        status: "ready",
      }),
      turnStart: 0,
      messageCount: 1,
    });
    assert.deepEqual(kept.briefing.data.media, [shot1]);

    const replaced = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        id: created.briefing.id,
        title: "Validation",
        status: "ready",
      }),
      media: [shot1, video1],
      turnStart: 0,
      messageCount: 1,
    });
    assert.deepEqual(replaced.briefing.data.media, [shot1, video1]);
  } finally {
    chat.dispose();
  }
});

test("briefingsInWindow holds back briefings older than the loaded page until it loads", () => {
  const message = (i: number): TranscriptMessage => ({
    i,
    kind: i % 2 === 0 ? "user" : "sage",
    text: `m${i}`,
    date: "2026-12-04T10:00:00Z",
  });
  const briefing = (id: string, updatedI: number) => ({
    id,
    sageId: "sage-1",
    anchorI: updatedI,
    updatedI,
    updateCount: 1,
    rolledMessageIds: [],
    data: briefingDataSchema.parse({ title: id, status: "ready", items: [] }),
    createdAt: "2026-12-04T10:00:00Z",
    updatedAt: "2026-12-04T10:00:00Z",
  });
  const briefings = [briefing("old", 3), briefing("edge", 10), briefing("new", 12)];
  const order = (messages: TranscriptMessage[], more: boolean) =>
    foldTranscript(messages, briefingsInWindow(briefings, messages, more)).map(
      (entry) =>
        entry.kind === "message" ? `msg:${entry.message.i}` : `bf:${entry.briefing.id}`,
    );

  const latest = [10, 11, 12, 13].map(message);
  // Older messages unloaded: "old" waits instead of heading the page.
  assert.deepEqual(order(latest, true), [
    "msg:10", "bf:edge", "msg:11", "msg:12", "bf:new", "msg:13",
  ]);
  // Whole chat loaded: every briefing shows.
  assert.deepEqual(order(latest, false), [
    "bf:old", "msg:10", "bf:edge", "msg:11", "msg:12", "bf:new", "msg:13",
  ]);
  // An earlier page reaches back past it: it shows in place.
  const earlier = [2, 3, 4, ...latest.map((m) => m.i)].map(message);
  assert.deepEqual(order(earlier, true).slice(0, 4), [
    "msg:2", "msg:3", "bf:old", "msg:4",
  ]);
  // History not in yet: nothing flashes in ahead of it.
  assert.deepEqual(briefingsInWindow(briefings, [], false), []);
  assert.deepEqual(briefingsInWindow(briefings, [], true), []);
});

test("updating a briefing after an intervening user conversation does not roll the user's sage replies", () => {
  const { chat, store } = setupDb();
  try {
    const [u0] = chat.append("user", "Kick off baseline reset");
    const [s0] = chat.append("sage", "Started specialist; let's chat mechanics meanwhile.");
    const first = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        title: "Baseline reset",
        status: "working",
      }),
      turnStart: u0!,
      messageCount: chat.stats().messages,
    });

    chat.append("user", "Thoughts on weapon resources");
    const [s1] = chat.append("sage", "Great breakdown on weapon resources.");
    chat.append("user", "Let's lock that in");
    const [s2] = chat.append("sage", "Locked in.");
    const [w1] = chat.append("work", "[game-developer] report: done");
    const [s3] = chat.append("sage", "Verified specialist work.");

    const updated = store.upsert({
      sageId: "sage-1",
      input: briefingToolInputSchema.parse({
        id: first.briefing.id,
        title: "Baseline reset — ready",
        status: "ready",
      }),
      turnStart: w1!,
      messageCount: chat.stats().messages,
    });

    assert.deepEqual(updated.briefing.rolledMessageIds, [w1]);
    assert.ok(!updated.briefing.rolledMessageIds.includes(s0!));
    assert.ok(!updated.briefing.rolledMessageIds.includes(s1!));
    assert.ok(!updated.briefing.rolledMessageIds.includes(s2!));
    assert.ok(!updated.briefing.rolledMessageIds.includes(s3!));
  } finally {
    chat.dispose();
  }
});
