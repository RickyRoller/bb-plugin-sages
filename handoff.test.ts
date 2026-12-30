import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";

const now = new Date().toISOString();
const sage = (id: string, name: string, fields: Record<string, unknown> = {}) => ({
  id,
  name,
  topic: "",
  instructions: "",
  createdAt: now,
  updatedAt: now,
  ...fields,
});

/** The sages plugin with sage "s1" (turn "turn-1") and sage "s2" (turn "turn-2"). */
async function setup(options: {
  envoy?: boolean;
  envoyProjectId?: string;
  handoffDelivery?: (input: Record<string, unknown>) => "started" | "steered" | "queued" | undefined;
} = {}) {
  let workers = 0;
  const handoffs: Record<string, unknown>[] = [];
  /** Worker threads still running or with queued messages; the Envoy's turn is live. */
  const busy = new Set<string>(options.envoy ? ["turn-e"] : []);
  /** Optional synthetic thread events per threadId, in descending seq order. */
  const threadEvents = new Map<string, Array<{ type: string; scope: { kind: string; turnId?: string }; data: unknown }>>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    experimental_hostEntry: true,
    sdk: {
      threads: {
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          ({ "turn-1": { sageId: "s1" }, "turn-2": { sageId: "s2" }, "turn-e": { sageId: "se" } })[
            threadId
          ] ?? {},
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            environmentId: "env-1",
            status: busy.has(threadId) ? "active" : "idle",
          }),
        list: async () => [],
        events: {
          list: async ({ threadId }: { threadId: string }) =>
            threadEvents.get(threadId) ?? [],
        },
        queuedMessages: { list: async () => [] },
        send: async () => ({}),
      },
      projects: {
        list: async () => [
          { id: "project-1", name: "Personal", kind: "personal" },
          { id: "proj_wallet", name: "wallet-base", kind: "project" },
          { id: "proj_backend", name: "backend-base", kind: "project" },
        ],
      },
      plugins: {
        callRpc: async (args: { method: string; input: any }) => {
          if (args.method === "specialists_list") return { specialists: [] };
          if (args.method !== "specialists_handoff") return { ok: true };
          handoffs.push(args.input);
          const delivery = options.handoffDelivery?.(args.input);
          return {
            threadId: args.input.thread ?? `worker-${++workers}`,
            ...(delivery === undefined ? {} : { delivery }),
          };
        },
      },
    } as any,
  });
  await bb.storage.kv.set("sages", [
    sage("s1", "Dev", { threadId: "turn-1", running: true }),
    sage("s2", "Ops", { threadId: "turn-2", running: true }),
    ...(options.envoy ? [sage("se", "Fix", { envoyId: "envoy-1", threadId: "turn-e", running: true })] : []),
  ]);
  if (options.envoy) {
    const db = bb.storage.database();
    db.exec(
      "CREATE TABLE IF NOT EXISTS envoys (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL, launch TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO envoys VALUES (?, ?, ?, ?)").run(
      "envoy-1",
      "request-1",
      JSON.stringify({
        id: "envoy-1",
        requestId: "request-1",
        name: "Fix",
        nameSource: "explicit",
        directive: "Fix it",
        projectId: options.envoyProjectId ?? "project-1",
        threadId: null,
        environmentId: null,
        lifecycle: "active",
        creation: "ready",
        error: null,
        issue: null,
        prs: [],
        chatId: "se",
        kind: "chat",
        lanes: [
          {
            id: "lane-1",
            name: "UI",
            projectId: "project-1",
            threadId: "lane-thread",
            environmentId: "lane-env",
            creation: "ready",
            error: null,
            createdAt: now,
          },
        ],
        result: null,
        createdAt: now,
        updatedAt: now,
      }),
      "{}",
    );
  }
  await plugin(bb);
  const handoff = async (input: Record<string, unknown>, threadId = "turn-1") => {
    const result = await harness.behavior.callAgentTool("sage_handoff", input, { threadId });
    return typeof result === "string"
      ? { text: result, isError: false }
      : { text: (result as any).content[0].text as string, isError: (result as any).isError === true };
  };
  const idle = async (
    threadId: string,
    text: string,
    extra: { environmentId?: string | null } = {},
  ) => {
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: threadId,
        projectId: "project-1",
        ...(extra.environmentId === undefined ? {} : { environmentId: extra.environmentId }),
      }),
      lastAssistantText: text,
    } as any);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const reports = (threadId = "turn-1") =>
    harness.inspection.sdk
      .callsTo("threads.send")
      .map((call) => call[0] as any)
      .filter((sent) => sent.threadId === threadId)
      .map((sent) => sent.input[1].text as string);
  return { harness, handoffs, busy, threadEvents, handoff, idle, reports };
}

test("an Envoy's sage_handoff forwards the lane and thread for a follow-up", async () => {
  const s = await setup({ envoy: true });
  try {
    const result = await s.handoff(
      { specialist: "device-validator", task: "Screenshot", lane: "UI", thread: "worker-9" },
      "turn-e",
    );
    assert.equal(result.isError, false);
    assert.match(result.text, /^Sent the follow-up to device-validator in thread worker-9, under the lane "UI"/);
    assert.match(result.text, /thread: "worker-9"/);
    assert.equal(s.handoffs.length, 1);
    assert.equal(s.handoffs[0]!.thread, "worker-9");
    assert.equal(s.handoffs[0]!.parentThreadId, "lane-thread");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy's sage_handoff without a lane reports straight back to its chat", async () => {
  const s = await setup({ envoy: true });
  try {
    // Another sage's worker, which the Envoy must not follow up.
    await s.handoff({ specialist: "device-validator", task: "Set up" }, "turn-1");
    const first = await s.handoff({ specialist: "architect", task: "Assess complexity" }, "turn-e");
    assert.equal(first.isError, false);
    assert.match(first.text, /^Handed off to architect in thread worker-2 \(/);
    assert.match(first.text, /thread: "worker-2"/);
    assert.equal(s.handoffs[1]!.parentThreadId, undefined);
    assert.equal(s.handoffs[1]!.requestedBy, 'The Envoy "Fix"');
    await s.idle("worker-2", "Low complexity");
    assert.equal(s.reports("turn-e").length, 1);
    assert.match(s.reports("turn-e")[0]!, /^\[architect\] report \(thread worker-2\):\nLow complexity/);

    const again = await s.handoff({ specialist: "architect", task: "Check X", thread: "worker-2" }, "turn-e");
    assert.equal(again.isError, false);
    assert.match(again.text, /^Sent the follow-up to architect in thread worker-2/);
    assert.equal(s.handoffs.at(-1)!.thread, "worker-2");
    assert.equal(s.handoffs.at(-1)!.parentThreadId, undefined);
    await s.idle("worker-2", "X is fine");
    assert.equal(s.reports("turn-e").length, 2);

    const hijack = await s.handoff({ specialist: "device-validator", task: "Hijack", thread: "worker-1" }, "turn-e");
    assert.equal(hijack.isError, true);
    assert.match(hijack.text, /Thread worker-1 is not a handoff from Fix/);
    assert.equal(s.handoffs.length, 3);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a sage's follow-up re-arms its worker, and each turn's report is delivered once", async () => {
  const s = await setup();
  try {
    const first = await s.handoff({ specialist: "device-validator", task: "Set up a device" });
    assert.match(first.text, /thread: "worker-1"/);
    await s.idle("worker-1", "Device ready");
    assert.equal(s.reports().length, 1);
    assert.match(s.reports()[0]!, /^\[device-validator\] report \(thread worker-1\):\nDevice ready/);

    // Following up after it finished: tracked again, reported again.
    const again = await s.handoff({ specialist: "device-validator", task: "Screenshot", thread: "worker-1" });
    assert.equal(again.isError, false);
    assert.match(again.text, /^Sent the follow-up to device-validator in thread worker-1/);
    assert.equal(s.handoffs.at(-1)!.thread, "worker-1");
    assert.equal(s.handoffs.at(-1)!.parentThreadId, undefined);
    await s.idle("worker-1", "Screenshot taken");
    assert.equal(s.reports().length, 2);
    assert.match(s.reports()[1]!, /Screenshot taken/);
    await s.idle("worker-1", "stray idle");
    assert.equal(s.reports().length, 2);

    // Following up while it runs: the queued turn is reported too.
    await s.handoff({ specialist: "device-validator", task: "Step A", thread: "worker-1" });
    await s.handoff({ specialist: "device-validator", task: "Step B", thread: "worker-1" });
    await s.handoff({ specialist: "device-validator", task: "Step C", thread: "worker-1" });
    s.busy.add("worker-1");
    await s.idle("worker-1", "A done");
    await s.idle("worker-1", "B done");
    s.busy.delete("worker-1");
    await s.idle("worker-1", "C done");
    await s.idle("worker-1", "stray idle");
    assert.deepEqual(s.reports().slice(2).map((r) => r.split("\n")[1]), ["A done", "B done", "C done"]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a sage cannot follow up another sage's or an unknown thread", async () => {
  const s = await setup();
  try {
    await s.handoff({ specialist: "device-validator", task: "Set up" }, "turn-2");
    for (const thread of ["worker-1", "user-thread"]) {
      const result = await s.handoff({ specialist: "device-validator", task: "Hijack", thread });
      assert.equal(result.isError, true);
      assert.match(result.text, new RegExp(`Thread ${thread} is not a handoff from Dev`));
    }
    assert.equal(s.handoffs.length, 1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy's lane-less sage_handoff runs in the Envoy's project; project overrides it", async () => {
  const s = await setup({ envoy: true, envoyProjectId: "proj_wallet" });
  try {
    const first = await s.handoff({ specialist: "vera", task: "Assess" }, "turn-e");
    assert.equal(first.isError, false, first.text);
    assert.equal(s.handoffs[0]!.projectId, "proj_wallet");
    assert.equal(s.handoffs[0]!.environmentId, null);
    assert.equal(s.handoffs[0]!.parentThreadId, undefined);

    const cross = await s.handoff({ specialist: "vera", task: "Check API", project: "Backend-Base" }, "turn-e");
    assert.equal(cross.isError, false, cross.text);
    assert.equal(s.handoffs[1]!.projectId, "proj_backend");
    assert.equal(s.handoffs[1]!.environmentId, null);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy in the chat's own project keeps sharing the chat's workspace", async () => {
  const s = await setup({ envoy: true });
  try {
    await s.handoff({ specialist: "vera", task: "Assess" }, "turn-e");
    assert.equal(s.handoffs[0]!.projectId, "project-1");
    assert.equal(s.handoffs[0]!.environmentId, "env-1");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a sage's handoff shares its workspace unless project names another", async () => {
  const s = await setup();
  try {
    await s.handoff({ specialist: "vera", task: "Look" });
    assert.equal(s.handoffs[0]!.projectId, "project-1");
    assert.equal(s.handoffs[0]!.environmentId, "env-1");

    await s.handoff({ specialist: "vera", task: "Look", project: "proj_wallet" });
    assert.equal(s.handoffs[1]!.projectId, "proj_wallet");
    assert.equal(s.handoffs[1]!.environmentId, null);

    const unknown = await s.handoff({ specialist: "vera", task: "Look", project: "nowhere" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No project "nowhere"\. Projects: .*wallet-base \(proj_wallet\)/);
    assert.equal(s.handoffs.length, 2);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("project cannot be combined with a lane or a follow-up thread", async () => {
  const s = await setup({ envoy: true, envoyProjectId: "proj_wallet" });
  try {
    for (const extra of [{ lane: "UI" }, { thread: "worker-9" }]) {
      const result = await s.handoff({ specialist: "vera", task: "X", project: "wallet-base", ...extra }, "turn-e");
      assert.equal(result.isError, true);
      assert.match(result.text, /omit project/);
    }
    assert.equal(s.handoffs.length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a specialist switching environment directories stays tracked until its continuation turn finishes", async () => {
  const s = await setup();
  try {
    await s.handoff({ specialist: "game-developer", task: "Tune spear pacing" });
    // Turn 1 calls update_environment_directory and ends; bb emits thread.idle
    // before starting turn 2 in the new environment.
    s.threadEvents.set("worker-1", [
      {
        type: "turn/completed",
        scope: { kind: "turn", turnId: "t-1" },
        data: { status: "completed" },
      },
      {
        type: "system/operation",
        scope: { kind: "turn", turnId: "t-1" },
        data: {
          operation: "environment_directory_update",
          status: "completed",
          metadata: {
            previousEnvironmentId: "env-1",
            nextEnvironmentId: "env-2",
            nextPath: "/tmp/instance",
          },
        },
      },
    ]);
    await s.idle("worker-1", "Switched directory, continuing next turn.", {
      environmentId: "env-2",
    });
    assert.equal(s.reports().length, 0);

    // Turn 2 finishes in env-2 without another directory switch: now report.
    s.threadEvents.set("worker-1", [
      {
        type: "turn/completed",
        scope: { kind: "turn", turnId: "t-2" },
        data: { status: "completed" },
      },
      ...s.threadEvents.get("worker-1")!,
    ]);
    await s.idle("worker-1", "Spear pacing tuned and verified.", {
      environmentId: "env-2",
    });
    assert.equal(s.reports().length, 1);
    assert.match(
      s.reports()[0]!,
      /^\[game-developer\] report \(thread worker-1\):\nSpear pacing tuned and verified\./,
    );
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a steered follow-up forwards mode, does not inflate queued count, and reports delivery", async () => {
  let nextDelivery: "started" | "steered" | "queued" = "started";
  const s = await setup({ handoffDelivery: () => nextDelivery });
  try {
    await s.handoff({ specialist: "game-developer", task: "Build v1" });
    s.busy.add("worker-1");

    // Steer mid-turn: joins the running turn, so queued stays 0.
    nextDelivery = "steered";
    const steered = await s.handoff({
      specialist: "game-developer",
      task: "Also support Anim Lab",
      thread: "worker-1",
      mode: "steer",
    });
    assert.equal(steered.isError, false);
    assert.equal(s.handoffs.at(-1)!.mode, "steer");
    assert.match(steered.text, /^Steered game-developer's active turn in thread worker-1/);

    // Single idle completes the steered turn and stops tracking the worker.
    s.busy.delete("worker-1");
    await s.idle("worker-1", "Done with Anim Lab included");
    assert.equal(s.reports().length, 1);
    assert.match(s.reports()[0]!, /Done with Anim Lab included/);
    await s.idle("worker-1", "stray idle");
    assert.equal(s.reports().length, 1);

    // If steering falls back to queueing, queued increments so both turns report.
    nextDelivery = "started";
    await s.handoff({ specialist: "game-developer", task: "Turn 1", thread: "worker-1" });
    s.busy.add("worker-1");
    nextDelivery = "queued";
    const fallback = await s.handoff({
      specialist: "game-developer",
      task: "Turn 2",
      thread: "worker-1",
      mode: "steer",
    });
    assert.equal(fallback.isError, false);
    assert.match(
      fallback.text,
      /^Queued the follow-up for game-developer behind its active turn in thread worker-1 \(steering mid-turn was not supported/,
    );
    await s.idle("worker-1", "Turn 1 done");
    s.busy.delete("worker-1");
    await s.idle("worker-1", "Turn 2 done");
    assert.deepEqual(
      s.reports().slice(1).map((r) => r.split("\n")[1]),
      ["Turn 1 done", "Turn 2 done"],
    );

    // Reject mode without thread.
    const bad = await s.handoff({
      specialist: "game-developer",
      task: "New task",
      mode: "steer",
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /only applies when `thread` is provided/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy's lane follow-up forwards mode and reports steered delivery", async () => {
  const s = await setup({ envoy: true, handoffDelivery: () => "steered" });
  try {
    const result = await s.handoff(
      {
        specialist: "device-validator",
        task: "Check landscape too",
        lane: "UI",
        thread: "worker-9",
        mode: "steer",
      },
      "turn-e",
    );
    assert.equal(result.isError, false);
    assert.equal(s.handoffs[0]!.mode, "steer");
    assert.match(
      result.text,
      /^Steered device-validator's active turn in thread worker-9, under the lane "UI"/,
    );
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("sage_handoff forwards reasoningLevel as override for new threads and rejects it on follow-ups", async () => {
  const s = await setup({ envoy: true });
  try {
    // Omitting reasoningLevel omits override.
    const plain = await s.handoff({ specialist: "game-developer", task: "Default reasoning" });
    assert.equal(plain.isError, false);
    assert.equal("override" in s.handoffs[0]!, false);

    // Direct sage handoff forwards override: { reasoningLevel }.
    const direct = await s.handoff({
      specialist: "game-developer",
      task: "Hard refactor",
      reasoningLevel: "xhigh",
    });
    assert.equal(direct.isError, false);
    assert.deepEqual(s.handoffs[1]!.override, { reasoningLevel: "xhigh" });

    // Envoy laneHandoff forwards override: { reasoningLevel }.
    const lane = await s.handoff(
      {
        specialist: "device-validator",
        task: "Deep UI check",
        lane: "UI",
        reasoningLevel: "persistent",
      },
      "turn-e",
    );
    assert.equal(lane.isError, false);
    assert.deepEqual(s.handoffs[2]!.override, { reasoningLevel: "persistent" });

    // Reject reasoningLevel with thread (direct and lane).
    const badDirect = await s.handoff({
      specialist: "game-developer",
      task: "Follow up",
      thread: "worker-1",
      reasoningLevel: "xhigh",
    });
    assert.equal(badDirect.isError, true);
    assert.match(badDirect.text, /reasoningLevel.*new handoff thread/i);

    const badLane = await s.handoff(
      {
        specialist: "device-validator",
        task: "Follow up",
        lane: "UI",
        thread: "worker-9",
        reasoningLevel: "xhigh",
      },
      "turn-e",
    );
    assert.equal(badLane.isError, true);
    assert.match(badLane.text, /reasoningLevel.*new handoff thread/i);
    assert.equal(s.handoffs.length, 3);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("sage_handoff chains multiple steps automatically and only wakes the sage at the end or on failure", async () => {
  const s = await setup({ envoy: true });
  try {
    const badLane = await s.handoff(
      {
        specialist: "lumiel",
        task: "Step 1",
        lane: "UI",
        then: [{ specialist: "art-director", task: "Step 2" }],
      },
      "turn-e",
    );
    assert.equal(badLane.isError, true);
    assert.match(badLane.text, /cannot be combined with `lane`/i);

    const res = await s.handoff({
      specialist: "lumiel",
      task: "Generate initial concept",
      then: [
        { specialist: "art-director", task: "Critique concept", reasoningLevel: "high" },
        { specialist: "lumiel", task: "Revise concept" },
        { specialist: "reviewer", task: "Final QA check", project: "proj_backend" },
      ],
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /Chain \(4 steps\): lumiel -> art-director -> lumiel -> reviewer/);
    assert.equal(s.handoffs.length, 1);

    // Step 1 finishes -> automatically spawns step 2 (art-director with high reasoning).
    await s.harness.events.emit("thread.idle", {
      thread: makeThreadResponse({ id: "worker-1", projectId: "project-1", environmentId: "env-1", status: "idle" }),
      lastAssistantText: "Generated /tmp/concept_v1.png",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.handoffs.length, 2);
    assert.equal(s.handoffs[1]!.specialist, "art-director");
    assert.deepEqual(s.handoffs[1]!.override, { reasoningLevel: "high" });
    assert.match(String(s.handoffs[1]!.task), /Generated \/tmp\/concept_v1\.png/);

    // Step 2 finishes -> automatically spawns step 3 (lumiel).
    await s.harness.events.emit("thread.idle", {
      thread: makeThreadResponse({ id: "worker-2", projectId: "project-1", environmentId: "env-1", status: "idle" }),
      lastAssistantText: "Needs warmer rim lighting",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.handoffs.length, 3);
    assert.equal(s.handoffs[2]!.specialist, "lumiel");
    assert.match(String(s.handoffs[2]!.task), /Earlier steps: 1\. lumiel \(thread worker-1\)/);

    // Step 3 fails -> chain stops before step 4.
    await s.harness.events.emit("thread.failed", {
      thread: makeThreadResponse({ id: "worker-3", projectId: "project-1", environmentId: "env-1", status: "idle" }),
      error: "GPU out of memory",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.handoffs.length, 3);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});
