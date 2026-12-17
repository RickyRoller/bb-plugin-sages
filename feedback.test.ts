import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, { type ListedSage, type Preferences } from "./server.ts";
import { FEEDBACK_TOOL } from "./feedback.ts";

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

/** Lead "lead" (turn-lead), acolyte "inbox" (turn-inbox), closed acolyte "closed", Envoy chat "se" (turn-e) with lane "UI" (lane-thread). */
async function setup(feedbackTargetSageId: string | null) {
  const threads: Record<string, Parameters<typeof makeThreadResponse>[0]> = {
    "lane-thread": { title: "UI lane" },
    "worker-lane": { originPluginId: "specialists", parentThreadId: "lane-thread", title: "Device check" },
    "worker-chat": { originPluginId: "specialists", parentThreadId: "turn-e" },
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    experimental_hostEntry: true,
    // Ordinary threads get the plugin's CLI skill; the fake host must know it.
    agentSkillIds: ["sages"],
    sdk: {
      threads: {
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          ({ "turn-lead": { sageId: "lead" }, "turn-inbox": { sageId: "inbox" }, "turn-e": { sageId: "se" } })[
            threadId
          ] ?? {},
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({
            threadId,
            metadata: threadId.startsWith("worker-") ? { specialist: "device-validator" } : {},
          })),
        }),
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            providerId: "provider-x",
            status: "idle",
            ...threads[threadId],
          }),
        list: async () => [],
        queuedMessages: { list: async () => [] },
        send: async () => ({}),
      },
      projects: { get: async () => ({ id: "project-1", name: "Widgets", sources: [] }) },
      plugins: { callRpc: async () => ({ ok: true }) },
      // Partial stubs: only what the plugin calls is faked.
    } as unknown as NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"],
  });
  await bb.storage.kv.set("sages", [
    sage("lead", "Dev", { threadId: "turn-lead" }),
    sage("inbox", "Tooling", { parentId: "lead", threadId: "turn-inbox" }),
    sage("closed", "Old", { parentId: "lead", archivedAt: now }),
    sage("se", "Fix", { envoyId: "envoy-1", threadId: "turn-e" }),
  ]);
  await bb.storage.kv.set("preferences", { feedbackTargetSageId });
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
      projectId: "project-1",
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
  await plugin(bb);
  const offered = async (threadId: string, pluginMetadata: Record<string, string | boolean>, originPluginId: string | null = null) =>
    (
      await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          thread: { id: threadId },
          pluginMetadata,
          origin: { pluginId: originPluginId },
        }),
      )
    ).tools.some((tool) => tool.name === FEEDBACK_TOOL);
  const report = async (threadId: string, input: Record<string, unknown>) => {
    const result = await harness.behavior.callAgentTool(FEEDBACK_TOOL, input, { threadId, projectId: "project-1" });
    if (typeof result === "string") return { text: result, isError: false };
    const [part] = result.content;
    return { text: part?.type === "text" ? part.text : "", isError: result.isError === true };
  };
  const history = async (id: string) =>
    (
      (await harness.behavior.callRpc("sages_history", { id, before: null, limit: 200 })) as {
        messages: { kind: string; text: string }[];
      }
    ).messages;
  const listed = async (id: string) =>
    ((await harness.behavior.callRpc("sages_list", null)) as { sages: ListedSage[] }).sages.find(
      (each) => each.id === id,
    );
  return { harness, offered, report, history, listed };
}

const callers = {
  envoyChat: ["turn-e", { sageId: "se" }, null],
  lane: ["lane-thread", { envoyId: "envoy-1", laneId: "lane-1" }, null],
  specialist: ["worker-lane", {}, "specialists"],
  summary: ["summary", { sagesSummary: true }, "sages"],
  lead: ["turn-lead", { sageId: "lead" }, null],
  target: ["turn-inbox", { sageId: "inbox" }, null],
  ordinary: ["user-thread", {}, null],
  otherPlugin: ["other", {}, "side-chat"],
  staleLane: ["not-the-lane", { envoyId: "envoy-1", laneId: "lane-1" }, null],
} as const;

test("report_feedback is offered only to Envoy chats, lanes and specialists, with an open inbox", async () => {
  const s = await setup("inbox");
  try {
    const got: Record<string, boolean> = {};
    for (const [name, [id, metadata, origin]] of Object.entries(callers))
      got[name] = await s.offered(id, metadata, origin);
    assert.deepEqual(got, {
      envoyChat: true,
      lane: true,
      specialist: true,
      summary: false,
      lead: false,
      target: false,
      ordinary: false,
      otherPlugin: false,
      staleLane: false,
    });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("report_feedback is offered nowhere without an open, non-Envoy inbox", async () => {
  for (const target of [null, "missing", "closed", "se"]) {
    const s = await setup(target);
    try {
      for (const [id, metadata, origin] of Object.values(callers))
        assert.equal(await s.offered(id, metadata, origin), false, `${target} / ${id}`);
      const result = await s.report("lane-thread", { summary: "x", details: "y" });
      assert.equal(result.isError, true);
      assert.match(result.text, /No feedback inbox is configured/);
    } finally {
      await s.harness.lifecycle.dispose();
    }
  }
});

test("a report is appended silently to the inbox with who sent it", async () => {
  const s = await setup("inbox");
  try {
    const lane = await s.report("lane-thread", {
      summary: "Install script hangs",
      details: "npm ci never returns in a fresh worktree",
      kind: "bug",
    });
    assert.deepEqual(lane, { text: 'Logged to "Tooling" feedback inbox. Continue your task.', isError: false });
    const worker = await s.report("worker-lane", { summary: "Skill is stale", details: "Points at a removed path" });
    assert.equal(worker.isError, false);
    const chat = await s.report("turn-e", { summary: "Prompt gap", details: "No rule for X", kind: "prompt_gap" });
    assert.equal(chat.isError, false);

    const entries = (await s.history("inbox")).filter((each) => each.kind === "work").map((each) => each.text);
    assert.deepEqual(entries, [
      '[feedback bug] Install script hangs\nFrom: @thread:lane-thread · lane "UI" of Envoy "Fix" · thread "UI lane" · project "Widgets" · provider provider-x\nnpm ci never returns in a fresh worktree',
      '[feedback friction] Skill is stale\nFrom: @thread:worker-lane · specialist "device-validator" for lane "UI" of Envoy "Fix" · thread "Device check" · project "Widgets" · provider provider-x\nPoints at a removed path',
      '[feedback prompt_gap] Prompt gap\nFrom: @thread:turn-e · Envoy "Fix" chat · project "Widgets" · provider provider-x\nNo rule for X',
    ]);
    assert.equal((await s.listed("inbox"))?.unread, true);
    assert.equal((await s.listed("inbox"))?.running, false);
    assert.equal(s.harness.inspection.sdk.callsTo("threads.spawn").length, 0);
    assert.equal(s.harness.inspection.sdk.callsTo("threads.send").length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("sages_set_preferences saves and clears the feedback inbox", async () => {
  const s = await setup(null);
  try {
    const set = (await s.harness.behavior.callRpc("sages_set_preferences", { feedbackTargetSageId: "inbox" })) as Preferences;
    assert.equal(set.feedbackTargetSageId, "inbox");
    assert.equal(await s.offered("lane-thread", { envoyId: "envoy-1", laneId: "lane-1" }), true);
    // Another field left out keeps the inbox.
    const kept = (await s.harness.behavior.callRpc("sages_set_preferences", { readyHandoffSpecialist: "x" })) as Preferences;
    assert.equal(kept.feedbackTargetSageId, "inbox");
    const cleared = (await s.harness.behavior.callRpc("sages_set_preferences", { feedbackTargetSageId: null })) as Preferences;
    assert.equal(cleared.feedbackTargetSageId, null);
    assert.equal(await s.offered("lane-thread", { envoyId: "envoy-1", laneId: "lane-1" }), false);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});
