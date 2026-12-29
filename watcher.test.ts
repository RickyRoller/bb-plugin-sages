import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_WATCHER_THRESHOLDS,
  WATCHER_SYSTEM_PROMPT,
  WATCH_NOTES_MAX_CHARS,
  ackWatchedThread,
  buildWatcherPrompt,
  createThreadWatchState,
  ingestThreadEvents,
  parseWatcherVerdict,
  sageWatchSchema,
  shouldEvaluateThread,
  verdictToSystemIssue,
  type RawThreadEvent,
} from "./watcher.ts";
import {
  formatSystemIssue,
  parseSystemIssueWorkLine,
} from "./system-issue.ts";
import { parseStoredSages } from "./server.ts";

test("ingestThreadEvents captures goal, tool steps, and error streaks", () => {
  const state = createThreadWatchState({
    threadId: "thr_spec1",
    sageId: "0affd457",
    role: "specialist",
    specialistName: "game-developer",
    now: 1_000,
  });

  const events: RawThreadEvent[] = [
    {
      seq: 1,
      type: "client/turn/requested",
      data: {
        input: [{ type: "text", text: "Fix FBX root motion import in UE 5.9" }],
      },
    },
    {
      seq: 2,
      type: "item/completed",
      data: {
        item: {
          type: "fileChange",
          status: "completed",
          changes: [{ path: "Tools/import_fbx.py" }],
        },
      },
    },
    {
      seq: 3,
      type: "item/completed",
      data: {
        item: {
          type: "commandExecution",
          command: "python3 Tools/import_fbx.py",
          exitCode: 1,
          aggregatedOutput: "Traceback: Interchange pipeline rejected take",
        },
      },
    },
    {
      seq: 4,
      type: "item/completed",
      data: {
        item: {
          type: "commandExecution",
          command: "python3 Tools/import_fbx.py --force",
          exitCode: 1,
          aggregatedOutput: "Still failed",
        },
      },
    },
    {
      seq: 5,
      type: "item/completed",
      data: {
        item: {
          type: "commandExecution",
          command: "python3 Tools/import_fbx.py --hack",
          exitCode: 1,
          aggregatedOutput: "Crash",
        },
      },
    },
  ];

  ingestThreadEvents(state, events);
  assert.equal(state.cursorSeq, 5);
  assert.equal(state.goal, "Fix FBX root motion import in UE 5.9");
  assert.equal(state.totalToolSteps, 4);
  assert.equal(state.stepsSinceCheck, 4);
  assert.equal(state.consecutiveErrors, 3);

  // Re-ingesting the same events is a no-op.
  ingestThreadEvents(state, events);
  assert.equal(state.totalToolSteps, 4);

  // Error streak triggers evaluation once minErrorCheckIntervalMs has elapsed.
  assert.equal(shouldEvaluateThread(state, 1_000 + 30_000), null);
  assert.equal(shouldEvaluateThread(state, 1_000 + 65_000), "errors");
});

test("shouldEvaluateThread enforces step threshold, time threshold, and flag cooldown", () => {
  const state = createThreadWatchState({
    threadId: "thr_spec2",
    sageId: "0affd457",
    role: "specialist",
    specialistName: "engineer",
    now: 0,
  });

  // Below minTotalSteps -> never triggers.
  state.totalToolSteps = 3;
  state.stepsSinceCheck = 3;
  assert.equal(shouldEvaluateThread(state, 500_000), null);

  // At stepsPerCheck -> triggers on steps.
  state.totalToolSteps = DEFAULT_WATCHER_THRESHOLDS.stepsPerCheck;
  state.stepsSinceCheck = DEFAULT_WATCHER_THRESHOLDS.stepsPerCheck;
  assert.equal(shouldEvaluateThread(state, 10_000), "steps");

  // Time-based trigger after 3 minutes with >= 5 steps.
  state.stepsSinceCheck = DEFAULT_WATCHER_THRESHOLDS.timeCheckSteps;
  state.lastCheckedAt = 0;
  assert.equal(shouldEvaluateThread(state, 181_000), "time");

  // After a flag, cooldown suppresses routine step checks until cooldown expires or override steps hit.
  state.lastFlaggedAt = 180_000;
  state.stepsSinceCheck = DEFAULT_WATCHER_THRESHOLDS.stepsPerCheck;
  assert.equal(shouldEvaluateThread(state, 200_000), null);
  state.stepsSinceCheck = 20;
  assert.equal(shouldEvaluateThread(state, 200_000), null);
  assert.equal(DEFAULT_WATCHER_THRESHOLDS.flagCooldownOverrideSteps, 50);
  state.stepsSinceCheck = DEFAULT_WATCHER_THRESHOLDS.flagCooldownOverrideSteps;
  assert.equal(shouldEvaluateThread(state, 200_000), "steps");
});

test("ingestThreadEvents keeps up to 800 chars of follow-up steering/triage messages", () => {
  const state = createThreadWatchState({
    threadId: "thr_triage",
    sageId: "0affd457",
    role: "specialist",
    specialistName: "game-developer",
    now: 0,
  });

  const padding = "Root-cause citation detail. ".repeat(15); // ~420 chars (> old 300-char limit)
  const approval = "[Pipeline Triage — Lane 2 APPROVED: #if WITH_EDITOR guard in AnimBridge.cpp]";
  const followUp = `${padding}${approval}`;
  assert.ok(followUp.length > 400 && followUp.length < 800);

  const veryLong = `${"x".repeat(850)} TAIL_SHOULD_TRUNCATE`;

  ingestThreadEvents(state, [
    {
      seq: 1,
      type: "client/turn/requested",
      data: { input: [{ type: "text", text: "Initial task" }] },
    },
    {
      seq: 2,
      type: "client/turn/requested",
      data: { input: [{ type: "text", text: followUp }] },
    },
    {
      seq: 3,
      type: "client/turn/requested",
      data: { input: [{ type: "text", text: veryLong }] },
    },
  ]);

  assert.equal(state.entries.length, 2);
  assert.equal(state.entries[0]?.kind, "user");
  assert.match(state.entries[0]?.text ?? "", /Lane 2 APPROVED: #if WITH_EDITOR guard/);
  assert.equal(state.entries[1]?.text.length, 800);
  assert.ok(state.entries[1]?.text.endsWith("…"));
});

test("ackWatchedThread resets cooldown, records ack in prompt, and prompt covers triage/report_system_issue", () => {
  const state = createThreadWatchState({
    threadId: "thr_ack1",
    sageId: "0affd457",
    role: "specialist",
    specialistName: "game-developer",
    now: 0,
  });
  state.totalToolSteps = 30;
  state.stepsSinceCheck = 25;
  state.lastFlaggedAt = 0;

  ackWatchedThread(
    state,
    "Lane 2 APPROVED #if WITH_EDITOR guard — do not re-flag",
    100_000,
  );
  assert.equal(state.lastFlaggedAt, 100_000);
  assert.equal(state.stepsSinceCheck, 0);

  // Subsequent routine steps during cooldown are suppressed.
  state.stepsSinceCheck = 15;
  assert.equal(shouldEvaluateThread(state, 160_000), null);

  const prompt = buildWatcherPrompt({
    state,
    sageName: "Animation pipeline",
    isAcolyte: true,
    watchNotes: "",
    reason: "steps",
  });
  assert.match(prompt, /\[acked\] Lane 2 APPROVED #if WITH_EDITOR guard/);
  assert.match(prompt, /\[user\] \[watcher ack\] Lane 2 APPROVED #if WITH_EDITOR guard/);

  assert.match(WATCHER_SYSTEM_PROMPT, /report_system_issue/);
  assert.match(WATCHER_SYSTEM_PROMPT, /Lane 2 APPROVED/);
});

test("sageWatchSchema accepts notes up to 2000 chars and rejects oversized notes", () => {
  assert.equal(WATCH_NOTES_MAX_CHARS, 2000);
  const ok = sageWatchSchema.safeParse({
    active: true,
    persistent: true,
    notes: "a".repeat(600),
    armedAt: "2026-12-29T00:00:00.000Z",
  });
  assert.equal(ok.success, true);

  const tooLong = sageWatchSchema.safeParse({
    active: true,
    persistent: true,
    notes: "a".repeat(2001),
    armedAt: "2026-12-29T00:00:00.000Z",
  });
  assert.equal(tooLong.success, false);
});

test("parseWatcherVerdict parses plain and fenced JSON and ignores junk", () => {
  const plain = parseWatcherVerdict(
    JSON.stringify({
      verdict: "flag",
      confidence: "high",
      kind: "architecture",
      summary: "Specialist is rewriting the entire anim importer as a workaround",
      details: "Instead of fixing the bone map, it added 4 new parser modules.",
    }),
  );
  assert.equal(plain?.verdict, "flag");
  assert.equal(plain?.confidence, "high");
  assert.equal(plain?.kind, "architecture");

  const fenced = parseWatcherVerdict(
    "Here is the check:\n```json\n{\"verdict\":\"on_track\",\"confidence\":\"high\",\"kind\":\"friction\",\"summary\":\"\",\"details\":\"\"}\n```",
  );
  assert.equal(fenced?.verdict, "on_track");

  assert.equal(parseWatcherVerdict("not json at all"), null);
});

test("verdictToSystemIssue suppresses low-confidence flags and formats watcher report for auditor", () => {
  const state = createThreadWatchState({
    threadId: "thr_offrails",
    sageId: "0affd457",
    role: "specialist",
    specialistName: "game-developer",
    title: "game-developer: Fix spear root motion",
  });
  state.goal = "Fix spear root motion";
  state.flaggedSummaries.push("Earlier unrelated warning");

  const prompt = buildWatcherPrompt({
    state,
    sageName: "Animation pipeline",
    isAcolyte: true,
    watchNotes: "Do not write a custom FBX parser",
    reason: "steps",
  });
  assert.match(prompt, /Do not write a custom FBX parser/);
  assert.match(prompt, /Earlier unrelated warning/);

  // Low confidence is suppressed.
  assert.equal(
    verdictToSystemIssue(
      {
        verdict: "flag",
        confidence: "low",
        kind: "friction",
        summary: "Maybe slow",
        details: "Took a few tries",
      },
      state,
      "Animation pipeline",
      true,
    ),
    null,
  );

  const issue = verdictToSystemIssue(
    {
      verdict: "flag",
      confidence: "high",
      kind: "architecture",
      summary: "game-developer is building a custom FBX parser workaround",
      details: "Added 600 lines of custom binary parsing instead of fixing the UE5 Interchange flag.",
    },
    state,
    "Animation pipeline",
    true,
  );
  assert.ok(issue);
  assert.equal(issue.system, "watcher");
  assert.match(issue.details, /bb sages send 0affd457/);
  assert.match(issue.details, /@thread:thr_offrails/);

  const formatted = formatSystemIssue(issue, {
    threadId: "thr_offrails",
    role: "watcher",
    specialist: "game-developer",
    title: "game-developer: Fix spear root motion",
    project: "Delarune: Finalis",
    watchedOwner: {
      sageId: "0affd457",
      sageName: "Animation pipeline",
      isAcolyte: true,
    },
  });
  const parsed = parseSystemIssueWorkLine(formatted);
  assert.ok(parsed);
  assert.equal(parsed.kind, "architecture");
  assert.equal(parsed.threadId, "thr_offrails");
  assert.match(
    parsed.meta ?? "",
    /watcher on specialist "game-developer" for acolyte "Animation pipeline" \(0affd457\)/,
  );
});

test("parseStoredSages repairs oversized watch.notes, preserves invalid entries, and flags corrupted root", () => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const log = {
    warn: (m: string) => warnings.push(m),
    error: (m: string) => errors.push(m),
  };

  const valid = {
    id: "sage_ok",
    name: "Valid Sage",
    topic: "Testing",
    instructions: "",
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
  const oversized = {
    ...valid,
    id: "sage_big",
    watch: {
      active: true,
      notes: "x".repeat(WATCH_NOTES_MAX_CHARS + 50),
      armedAt: "2026-12-29T00:00:00.000Z",
    },
  };
  const broken = { id: "sage_bad", name: 123 };

  const res = parseStoredSages([valid, oversized, broken], log);
  assert.equal(res.corruptedRoot, false);
  assert.equal(res.sages.length, 2);
  assert.equal(res.sages[0]?.id, "sage_ok");
  assert.equal(res.sages[1]?.id, "sage_big");
  assert.equal(res.sages[1]?.watch?.notes.length, WATCH_NOTES_MAX_CHARS);
  assert.deepEqual(res.skippedRaw, [broken]);
  assert.equal(warnings.length, 1);
  assert.equal(errors.length, 1);

  const corrupt = parseStoredSages({ not: "an array" }, log);
  assert.equal(corrupt.corruptedRoot, true);
  assert.deepEqual(corrupt.sages, []);
  assert.deepEqual(corrupt.skippedRaw, []);

  const empty = parseStoredSages(undefined, log);
  assert.equal(empty.corruptedRoot, false);
  assert.deepEqual(empty.sages, []);
});
