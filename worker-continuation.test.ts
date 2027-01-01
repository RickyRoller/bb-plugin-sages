import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_CHAIN_STEPS,
  buildSpecialistsHandoffInput,
  buildTurnDefaults,
  formatChainAdvanceErrorReport,
  formatChainFailureReport,
  formatChainFinalReport,
  formatChainStepTask,
  formatWorkerModelLabel,
  handoffChainStepSchema,
  hasEnvironmentDirectorySwitchInLatestTurn,
  validateSageHandoffOptions,
} from "./server.ts";

const switchEvent = (turnId: string, nextEnvironmentId: string, status = "completed") => ({
  type: "system/operation",
  scope: { kind: "turn", turnId },
  data: {
    operation: "environment_directory_update",
    status,
    metadata: {
      previousEnvironmentId: "env-1",
      nextEnvironmentId,
      nextPath: "/tmp/instance",
    },
  },
});

const completedEvent = (turnId: string) => ({
  type: "turn/completed",
  scope: { kind: "turn", turnId },
  data: { status: "completed" },
});

test("detects completed environment_directory_update in the latest turn", () => {
  assert.equal(
    hasEnvironmentDirectorySwitchInLatestTurn(
      [completedEvent("t-1"), switchEvent("t-1", "env-2")],
      "env-2",
    ),
    true,
  );
});

test("returns false once a later continuation turn completes without switching", () => {
  assert.equal(
    hasEnvironmentDirectorySwitchInLatestTurn(
      [completedEvent("t-2"), completedEvent("t-1"), switchEvent("t-1", "env-2")],
      "env-2",
    ),
    false,
  );
});

test("returns false when no switch happened, status is not completed, or env id differs", () => {
  assert.equal(hasEnvironmentDirectorySwitchInLatestTurn([completedEvent("t-1")], "env-1"), false);
  assert.equal(
    hasEnvironmentDirectorySwitchInLatestTurn(
      [completedEvent("t-1"), switchEvent("t-1", "env-2", "failed")],
      "env-2",
    ),
    false,
  );
  assert.equal(
    hasEnvironmentDirectorySwitchInLatestTurn(
      [completedEvent("t-1"), switchEvent("t-1", "env-2")],
      "env-3",
    ),
    false,
  );
});

test("validateSageHandoffOptions rejects reasoningLevel with thread and allows it on new handoffs", () => {
  assert.doesNotThrow(() =>
    validateSageHandoffOptions({ reasoningLevel: "xhigh" }),
  );
  assert.doesNotThrow(() =>
    validateSageHandoffOptions({ lane: "UI", reasoningLevel: "persistent" }),
  );
  assert.doesNotThrow(() =>
    validateSageHandoffOptions({ thread: "worker-1", mode: "steer" }),
  );
  assert.throws(
    () =>
      validateSageHandoffOptions({
        thread: "worker-1",
        reasoningLevel: "xhigh",
      }),
    /reasoningLevel.*new handoff thread/i,
  );
  assert.throws(
    () =>
      validateSageHandoffOptions({
        lane: "UI",
        thread: "worker-9",
        reasoningLevel: "persistent",
      }),
    /reasoningLevel.*new handoff thread/i,
  );
});

test("buildSpecialistsHandoffInput forwards override.reasoningLevel for direct and lane handoffs and omits override when unset", () => {
  const withoutOverride = buildSpecialistsHandoffInput({
    specialist: "game-developer",
    task: "Default run",
    projectId: "proj-1",
    environmentId: "env-1",
    requestedBy: 'The sage "Dev" (a long-running chat agent)',
  });
  assert.equal("override" in withoutOverride, false);

  const directWithOverride = buildSpecialistsHandoffInput({
    specialist: "game-developer",
    task: "Hard refactor",
    projectId: "proj-1",
    environmentId: "env-1",
    requestedBy: 'The sage "Dev" (a long-running chat agent)',
    reasoningLevel: "xhigh",
  });
  assert.deepEqual(directWithOverride.override, { reasoningLevel: "xhigh" });
  assert.equal("parentThreadId" in directWithOverride, false);

  const laneWithOverride = buildSpecialistsHandoffInput({
    specialist: "device-validator",
    task: "Deep UI check",
    projectId: "proj-1",
    environmentId: "lane-env",
    parentThreadId: "lane-thread",
    requestedBy: 'The Envoy "Fix", for its lane "UI"',
    reasoningLevel: "persistent",
  });
  assert.deepEqual(laneWithOverride.override, { reasoningLevel: "persistent" });
  assert.equal(laneWithOverride.parentThreadId, "lane-thread");
});

test("validateSageHandoffOptions rejects then with lane and accepts multi-step chains", () => {
  const fourStepThen = [
    { specialist: "art-director", task: "Critique the generated concept" },
    { specialist: "lumiel", task: "Apply feedback and re-render" },
    { specialist: "reviewer", task: "Verify final output specs" },
  ];
  assert.doesNotThrow(() =>
    validateSageHandoffOptions({ then: fourStepThen }),
  );
  assert.doesNotThrow(() =>
    validateSageHandoffOptions({ project: "proj-1", then: fourStepThen }),
  );
  assert.throws(
    () =>
      validateSageHandoffOptions({
        lane: "UI",
        then: [{ specialist: "reviewer", task: "Check it" }],
      }),
    /cannot be combined with `lane`/i,
  );
  assert.equal(MAX_CHAIN_STEPS, 10);
  const parsed = handoffChainStepSchema.parse({
    specialist: "  art-director ",
    task: "  Judge the lighting  ",
    project: "proj_game",
    reasoningLevel: "high",
  });
  assert.deepEqual(parsed, {
    specialist: "art-director",
    task: "Judge the lighting",
    project: "proj_game",
    reasoningLevel: "high",
  });
});

test("formatChainStepTask appends previous step output, earlier lineage, and truncates huge reports", () => {
  const step3 = formatChainStepTask({
    step: 3,
    total: 4,
    task: "Refine the render",
    previousSpecialist: "art-director",
    previousThreadId: "thr_step2",
    previousReport: "Increase rim light warmth and soften shadows.",
    priorSteps: [{ step: 1, specialist: "lumiel", threadId: "thr_step1" }],
  });
  assert.match(step3, /^Refine the render/);
  assert.match(step3, /Chain handoff \(step 3 of 4\):/);
  assert.match(step3, /Earlier steps: 1\. lumiel \(thread thr_step1\)/);
  assert.match(
    step3,
    /Previous step \(art-director, thread thr_step2\) completed with the following report:/,
  );
  assert.match(step3, /Increase rim light warmth and soften shadows\./);

  const huge = "x".repeat(65_000);
  const truncated = formatChainStepTask({
    step: 2,
    total: 2,
    task: "Summarize",
    previousSpecialist: "researcher",
    previousThreadId: "thr_big",
    previousReport: huge,
  });
  assert.match(truncated, /\[truncated 5000 chars; full output is in thread thr_big\]/);
  assert.ok(truncated.length < 61_000);
});

test("formatChainFinalReport, formatChainFailureReport, and formatChainAdvanceErrorReport include step trails", () => {
  const finalReport = formatChainFinalReport({
    specialist: "reviewer",
    threadId: "thr_4",
    output: "All checks passed.",
    step: 4,
    total: 4,
    completed: [
      { step: 1, specialist: "lumiel", threadId: "thr_1" },
      { step: 2, specialist: "art-director", threadId: "thr_2" },
      { step: 3, specialist: "lumiel", threadId: "thr_3" },
    ],
  });
  assert.match(finalReport, /\[reviewer\] report \(thread thr_4, chain step 4\/4\):/);
  assert.match(finalReport, /All checks passed\./);
  assert.match(finalReport, /1\. lumiel \(thread thr_1\)/);
  assert.match(finalReport, /4\. reviewer \(thread thr_4\)/);

  const failedReport = formatChainFailureReport({
    specialist: "art-director",
    threadId: "thr_2",
    error: "provider timeout",
    step: 2,
    total: 4,
    completed: [{ step: 1, specialist: "lumiel", threadId: "thr_1" }],
    skipped: ["lumiel", "reviewer"],
  });
  assert.match(
    failedReport,
    /\[art-director\] failed at chain step 2\/4 \(thread thr_2\): provider timeout/,
  );
  assert.match(failedReport, /1\. lumiel \(thread thr_1\)/);
  assert.match(failedReport, /skipped remaining steps: lumiel -> reviewer\./);

  const advanceErr = formatChainAdvanceErrorReport({
    failedStep: 2,
    total: 3,
    nextSpecialist: "nonexistent-spec",
    error: "No specialist named nonexistent-spec",
    previousSpecialist: "lumiel",
    previousThreadId: "thr_1",
    previousOutput: "Saved /tmp/out.png",
    completed: [{ step: 1, specialist: "lumiel", threadId: "thr_1" }],
    skipped: ["reviewer"],
  });
  assert.match(
    advanceErr,
    /\[nonexistent-spec\] failed to start at chain step 2\/3: No specialist named nonexistent-spec/,
  );
  assert.match(advanceErr, /Saved \/tmp\/out\.png/);
  assert.match(advanceErr, /skipped remaining steps: reviewer\./);
});

test("buildTurnDefaults falls back to project-default or personal workspace for brand-new sages", () => {
  const standardNoExec = buildTurnDefaults({
    existingDefaults: null,
    project: { id: "proj_ce", kind: "standard", defaultExecutionOptions: null },
  });
  assert.deepEqual(standardNoExec, {
    projectId: "proj_ce",
    environment: { type: "project-default" },
    permissionMode: "full",
    executionInputSources: { permissionMode: "explicit" },
  });

  const standardWithExec = buildTurnDefaults({
    existingDefaults: null,
    project: {
      id: "proj_ce",
      kind: "standard",
      defaultExecutionOptions: {
        providerId: "antigravity",
        model: "gemini-4-neon",
        reasoningLevel: "high",
        serviceTier: "default",
      },
    },
  });
  assert.deepEqual(standardWithExec, {
    projectId: "proj_ce",
    providerId: "antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    serviceTier: "default",
    environment: { type: "project-default" },
    permissionMode: "full",
    executionInputSources: { permissionMode: "explicit" },
  });

  const personal = buildTurnDefaults({
    existingDefaults: null,
    project: { id: "proj_personal", kind: "personal" },
  });
  assert.deepEqual(personal, {
    projectId: "proj_personal",
    environment: { type: "host", workspace: { type: "personal" } },
    permissionMode: "full",
    executionInputSources: { permissionMode: "explicit" },
  });
});

test("buildTurnDefaults inherits parent defaults safely and applies CLI execution overrides", () => {
  const parentDefaults = {
    projectId: "proj_a",
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "medium",
    environment: { type: "reuse", environmentId: "env_parent" },
  };

  const sameProjectChild = buildTurnDefaults({
    existingDefaults: null,
    parentDefaults,
    project: { id: "proj_a", kind: "standard" },
  });
  assert.deepEqual(sameProjectChild.environment, {
    type: "reuse",
    environmentId: "env_parent",
  });
  assert.equal(sameProjectChild.model, "claude-opus-5-5");

  const otherProjectChild = buildTurnDefaults({
    existingDefaults: null,
    parentDefaults,
    project: { id: "proj_b", kind: "standard" },
  });
  assert.equal(otherProjectChild.projectId, "proj_b");
  assert.equal(otherProjectChild.model, "claude-opus-5-5");
  assert.deepEqual(otherProjectChild.environment, { type: "project-default" });

  const overridden = buildTurnDefaults({
    existingDefaults: {
      projectId: "proj_a",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      environment: { type: "reuse", environmentId: "env_old" },
    },
    project: { id: "proj_a", kind: "standard" },
    overrides: {
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      hostId: "host_123",
    },
  });
  assert.deepEqual(overridden, {
    projectId: "proj_a",
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "high",
    environment: {
      type: "host",
      hostId: "host_123",
      workspace: { type: "unmanaged", path: null },
    },
    permissionMode: "full",
    executionInputSources: {
      permissionMode: "explicit",
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
    },
  });

  const envOverride = buildTurnDefaults({
    existingDefaults: null,
    project: { id: "proj_a", kind: "standard" },
    overrides: { environmentId: "env_explicit" },
  });
  assert.deepEqual(envOverride.environment, {
    type: "reuse",
    environmentId: "env_explicit",
  });

  assert.throws(
    () =>
      buildTurnDefaults({
        existingDefaults: null,
        project: { id: "proj_a", kind: "standard" },
        overrides: { hostId: "host_1", environmentId: "env_1" },
      }),
    /Cannot combine --machine and --environment/,
  );
});

test("formatWorkerModelLabel reflects per-handoff reasoningLevel override and preserves existing follow-up label", () => {
  const preset = {
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "persistent",
  };
  assert.equal(
    formatWorkerModelLabel(preset, undefined),
    "codex/gpt-6.3-astra (persistent)",
  );
  assert.equal(
    formatWorkerModelLabel(preset, "max"),
    "codex/gpt-6.3-astra (max)",
  );
  assert.equal(
    formatWorkerModelLabel(preset, undefined, "codex/gpt-6.3-astra (low)"),
    "codex/gpt-6.3-astra (low)",
  );
  assert.equal(formatWorkerModelLabel(undefined, "max"), null);
});
