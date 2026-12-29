import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_WATCHER_THRESHOLDS,
  buildWatcherPrompt,
  createThreadWatchState,
  ingestThreadEvents,
  parseWatcherVerdict,
  shouldEvaluateThread,
  verdictToSystemIssue,
  type RawThreadEvent,
} from "./watcher.ts";
import {
  formatSystemIssue,
  parseSystemIssueWorkLine,
} from "./system-issue.ts";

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
  state.stepsSinceCheck = DEFAULT_WATCHER_THRESHOLDS.flagCooldownOverrideSteps;
  assert.equal(shouldEvaluateThread(state, 200_000), "steps");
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
