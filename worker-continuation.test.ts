import assert from "node:assert/strict";
import { test } from "node:test";
import { hasEnvironmentDirectorySwitchInLatestTurn } from "./server.ts";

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
