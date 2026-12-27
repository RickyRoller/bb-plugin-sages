import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSystemIssue,
  formatSystemIssueNotice,
  parseSystemIssueWorkLine,
  systemIssueParameters,
  systemIssueTarget,
} from "./system-issue.ts";

test("systemIssueTarget resolves only an open non-Envoy target for the matching project", () => {
  const sages = [
    { id: "auditor", envoyId: null, archivedAt: null },
    { id: "archived", envoyId: null, archivedAt: "2026-01-01T00:00:00Z" },
    { id: "envoy-chat", envoyId: "env-1", archivedAt: null },
  ];
  const map = {
    proj_delarune: "auditor",
    proj_archived: "archived",
    proj_envoy: "envoy-chat",
    proj_missing: "does-not-exist",
  };

  assert.equal(systemIssueTarget(sages, map, "proj_delarune")?.id, "auditor");
  assert.equal(systemIssueTarget(sages, map, "proj_other"), null);
  assert.equal(systemIssueTarget(sages, map, null), null);
  assert.equal(systemIssueTarget(sages, map, "proj_archived"), null);
  assert.equal(systemIssueTarget(sages, map, "proj_envoy"), null);
  assert.equal(systemIssueTarget(sages, map, "proj_missing"), null);
});

test("formatSystemIssue and parseSystemIssueWorkLine round-trip cleanly across caller roles", () => {
  const input = systemIssueParameters.parse({
    summary: "Animation export re-bakes every clip on single-frame tweaks",
    system: "animation pipeline",
    kind: "inefficiency",
    details:
      "Scripts/export_anim.py re-exports all 42 clips (~4m) when only 1 action changed.",
  });

  assert.equal(
    formatSystemIssueNotice(input),
    "System issue (inefficiency) [animation pipeline]: Animation export re-bakes every clip on single-frame tweaks",
  );

  const formatted = formatSystemIssue(input, {
    threadId: "thr_anim123",
    role: "acolyte",
    sageName: "Animation pipeline",
    title: "Animation pipeline",
    project: "Delarune: Finalis",
    provider: "codex",
  });

  assert.equal(
    formatted,
    [
      "[system-issue inefficiency] Animation export re-bakes every clip on single-frame tweaks (thread thr_anim123)",
      'From: @thread:thr_anim123 · acolyte "Animation pipeline" · system "animation pipeline" · project "Delarune: Finalis" · provider codex',
      "Scripts/export_anim.py re-exports all 42 clips (~4m) when only 1 action changed.",
    ].join("\n"),
  );

  const parsed = parseSystemIssueWorkLine(formatted);
  assert.deepEqual(parsed, {
    kind: "inefficiency",
    summary: "Animation export re-bakes every clip on single-frame tweaks",
    threadId: "thr_anim123",
    meta: 'From: @thread:thr_anim123 · acolyte "Animation pipeline" · system "animation pipeline" · project "Delarune: Finalis" · provider codex',
    details:
      "Scripts/export_anim.py re-exports all 42 clips (~4m) when only 1 action changed.",
  });

  // Regular specialist report lines are not matched.
  assert.equal(
    parseSystemIssueWorkLine(
      "[game-developer] report (thread thr_abc)\nDone.",
    ),
    null,
  );
});

test("formatSystemIssue handles specialist and regular thread callers with default kind", () => {
  const input = systemIssueParameters.parse({
    summary: "GAS ability enum requires edits in 5 files",
    details: "Adding a new spear ability touched 5 core switch statements.",
  });
  assert.equal(input.kind, "friction");

  const specialistReport = formatSystemIssue(input, {
    threadId: "thr_spec1",
    role: "specialist",
    specialist: "game-developer",
    title: "game-developer: Tune spear",
    project: "Delarune: Finalis",
    provider: "codex",
  });
  assert.match(
    specialistReport,
    /From: @thread:thr_spec1 · specialist "game-developer" · thread "game-developer: Tune spear"/,
  );

  const threadReport = formatSystemIssue(input, {
    threadId: "thr_plain1",
    role: "thread",
    title: "Quick combat test",
    project: "Delarune: Finalis",
    provider: "antigravity",
  });
  assert.match(
    threadReport,
    /From: @thread:thr_plain1 · thread "Quick combat test" · project "Delarune: Finalis"/,
  );
});
