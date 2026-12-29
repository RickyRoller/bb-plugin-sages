import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSpecialistsHandoffInput,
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
