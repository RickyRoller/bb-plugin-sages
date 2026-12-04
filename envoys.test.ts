import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
  makePluginAgentConfigurationContext,
  makeMessageDispatchHookContext,
} from "@get-bb/plugin-sdk/testing";
import { registerEnvoys, WATCHER_SCRIPT, type EnvoyConfig } from "./envoys.ts";
import { githubPr, issueLink, type Envoy } from "./envoy-contract.ts";

const specialist = {
  name: "ready-pr",
  description: "Follows up on ready PRs",
  prompt: "Monitor the PR",
  providerId: null,
  model: null,
  reasoningLevel: null,
};
const request = {
  requestId: "request-1",
  name: "",
  issueUrl: "https://tracker.example.com/team/issue/ABC-123/fix",
  request: {
    projectId: "project-1",
    environment: {
      type: "host",
      hostId: "host-1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    },
    input: [{ type: "text", text: "Fix login crash", mentions: [] }],
    permissionMode: "accept-edits",
  },
};
async function setup(
  options: {
    missingSpecialist?: boolean;
    spawnError?: unknown;
    hostError?: boolean;
    prepare?: boolean;
    noHandoff?: boolean;
    issueHosts?: string[];
    instructions?: string;
    sageInstructions?: Record<string, string>;
    /** Sages that were removed after starting an Envoy. */
    removedSages?: string[];
    model?: EnvoyConfig["model"];
    laneModel?: EnvoyConfig["laneModel"];
    /** Plugins listening for lifecycle changes, by plugin id. */
    lifecycleListeners?: Record<string, (input: any) => unknown>;
    /** Envoys get a chat (this fake) and work in lanes. */
    chat?: boolean;
    /** Stub for threads.experimental_regenerateTitle. */
    regenerateTitle?: (threadId: string) => Promise<{ title: string | null }>;
    /** The chat starts its first turn without reporting the thread, as before firstThreadId. */
    unreportedFirstThread?: boolean;
    /** What the chat's firstThread scan finds. */
    firstThread?: (chatId: string) => string | null;
  } = {},
) {
  /** What the fake chat was asked to do. */
  const chatLog = {
    opened: [] as string[],
    delivered: [] as { chatId: string; notice: string; report: string; start: boolean }[],
    stopped: [] as string[],
    renamed: [] as { chatId: string; name: string }[],
  };
  const userTurnIds = new Set<string>();
  /** The Automations plugin's records, as its RPCs see them. */
  const automations: {
    id: string;
    projectId: string;
    name: string;
    createdByThreadId: string | null;
    input: any;
  }[] = [];
  const reports: { name: string; outcome: string; text: string }[] = [];
  let spawnCount = 0;
  let handoffCount = 0;
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const metadata = new Map<string, Record<string, unknown>>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (options.hostError) throw new Error("Host temporarily offline");
      if (method === "prepareSource") return { commit: "a".repeat(40), branch: "main" };
      throw new Error(`unexpected host call ${method}`);
    },
    sdk: {
      projects: {
        get: async () => ({ id: "project-1", sources: [{ hostId: "host-1", path: "/repo/base", isDefault: true }] }),
        list: async () => [
          { id: "project-1", name: "Example", kind: "standard" },
        ],
      },
      environments: {
        get: async () => ({ id: "environment-1", hostId: "host-1" }),
      },
      threads: {
        spawn: async (args) => {
          spawnCount++;
          if (options.spawnError) throw options.spawnError;
          // bb rejects a host workspace without a machine, unless it is personal.
          const env = (args as any).environment;
          if (env?.type === "host" && !env.hostId && env.workspace?.type !== "personal")
            throw new Error("HTTP 400: hostId is required unless workspace.type is personal");
          const thread = makeThreadResponse({
            id: `thread-${spawnCount}`,
            environmentId: "environment-1",
            projectId: "project-1",
            title: String(args.title),
            originPluginId: "sages",
            status: "active",
          });
          threads.set(thread.id, thread);
          metadata.set(
            thread.id,
            args.pluginMetadata as Record<string, unknown>,
          );
          return thread;
        },
        list: async (args) =>
          args?.archived
            ? []
            : [...threads.values()].filter(
                (t) =>
                  !args?.originPluginId ||
                  t.originPluginId === args.originPluginId,
              ),
        get: async ({ threadId }: { threadId: string }) =>
          threads.get(threadId) ??
          makeThreadResponse({
            id: threadId,
            environmentId: "environment-1",
            projectId: "project-1",
          }),
        experimental_listPluginMetadata: async ({
          threadIds,
        }: {
          threadIds: readonly string[];
        }) => ({
          threads: threadIds.map((threadId) => ({
            threadId,
            metadata: metadata.get(threadId) ?? {},
          })),
        }),
        stop: async () => ({ ok: true }),
        archive: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("HTTP 404: Thread not found");
          threads.set(threadId, { ...thread, archivedAt: Date.now() });
          return {};
        },
        unarchive: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (thread)
            threads.set(threadId, { ...thread, archivedAt: null, canRestoreEnvironment: true });
          return { ok: true };
        },
        restoreEnvironment: async () => ({}),
        update: async () => ({}),
        send: async () => ({}),
        output: async () => ({ output: "Fixed and verified" }),
        ...(options.regenerateTitle
          ? {
              experimental_regenerateTitle: async ({ threadId }: { threadId: string }) => ({
                ...makeThreadResponse({ id: threadId, projectId: "project-1" }),
                ...(await options.regenerateTitle!(threadId)),
              }),
            }
          : {}),
      },
      plugins: {
        experimental_discoverRpc: async () =>
          Object.keys(options.lifecycleListeners ?? {}).map((pluginId) => ({
            pluginId,
            method: "envoy-lifecycle.v1.changed",
          })) as any,
        callRpc: async (args) => {
          if (args.method === "envoy-lifecycle.v1.changed")
            return options.lifecycleListeners![args.pluginId]!(args.input);
          if (args.method === "specialists_list")
            return {
              specialists: options.missingSpecialist
                ? []
                : [specialist],
            };
          if (args.pluginId === "automations") {
            const input = args.input as any;
            if (args.method === "automations_list")
              return automations.filter((a) => a.projectId === input.projectId);
            if (args.method === "automations_create") {
              const record = {
                id: `auto-${automations.length + 1}`,
                projectId: input.projectId,
                name: input.name,
                createdByThreadId: input.createdByThreadId ?? null,
                input,
              };
              automations.push(record);
              return record;
            }
            if (args.method === "automations_delete") {
              const at = automations.findIndex((a) => a.id === input.automationId);
              if (at >= 0) automations.splice(at, 1);
              return { ok: true };
            }
          }
          // Envoys hand off themselves; the plugin must never start one.
          if (String(args.method).startsWith("specialists_handoff"))
            handoffCount++;
          return { ok: true };
        },
      },
    },
  });
  const helpers = await registerEnvoys(bb, async () => ({
    preparedProjects: options.prepare ? ["project-1"] : [],
    installCommand: "npm ci",
    handoffSpecialist: options.noHandoff ? "" : "ready-pr",
    issueHosts: options.issueHosts ?? [],
    permissionMode: "full",
    instructions: options.instructions ?? "",
    sageInstructions: (sageId) => options.sageInstructions?.[sageId] ?? "",
    hasSage: (sageId) => !(options.removedSages ?? []).includes(sageId),
    model: options.model ?? null,
    laneModel: options.laneModel ?? null,
  }), (envoy, outcome, text) => reports.push({ name: envoy.name, outcome, text }),
  options.chat
    ? {
        open: async (envoy, _launch, onFirstThread) => {
          chatLog.opened.push(envoy.id);
          if (!options.unreportedFirstThread) onFirstThread?.(`turn:${envoy.id}`);
          return `chat-${envoy.id}`;
        },
        deliver: (chatId, notice, report, start) =>
          void chatLog.delivered.push({ chatId, notice, report, start }),
        stop: async (chatId) => void chatLog.stopped.push(chatId),
        lastReply: () => "Both lanes merged-ready and verified",
        // A chat turn's thread is "turn:<envoy id>".
        envoyOfTurn: async (threadId) =>
          threadId.startsWith("turn:") ? threadId.slice(5) : null,
        userTurn: (threadId) => userTurnIds.has(threadId),
        rename: (chatId, name) => void chatLog.renamed.push({ chatId, name }),
        firstThread: async (chatId) => options.firstThread?.(chatId) ?? null,
      }
    : null);
  async function sweep() {
    const service = harness.behavior.runService("envoy-recovery");
    await service.done;
  }
  const create = () =>
    harness.behavior.callRpc("envoys_create", request) as Promise<any>;
  return {
    bb,
    harness,
    helpers,
    create,
    sweep,
    threads,
    metadata,
    options,
    counts: () => ({ spawnCount, handoffCount }),
    automations,
    reports,
    chatLog,
    userTurnIds,
  };
}

test("URLs are explicit provider identities, not branch inference or arbitrary endpoints", () => {
  assert.equal(
    issueLink("https://tracker.example.com/team/issue/ABC-123/fix?x=1")?.key,
    "ABC-123",
  );
  assert.equal(
    issueLink("https://github.com/owner/repo/issues/42")?.key,
    "#42",
  );
  assert.equal(issueLink(""), null);
  assert.throws(() => issueLink("http://tracker.example.com/issue/ABC-123"));
  assert.throws(() =>
    issueLink("https://evil.test/team/issue/ABC-123", ["tracker.example.com"]),
  );
  assert.throws(() =>
    issueLink("https://tracker.example.com@evil.test/issue/ABC-123", [
      "tracker.example.com",
    ]),
  );
  assert.throws(() =>
    githubPr("https://github.com/owner/repo/pull/1/../../issues/2"),
  );
  assert.equal(githubPr("https://github.com/owner/repo/pull/123").number, 123);
});

test("without a ready-PR handoff, attached PRs are recorded but never watched", async () => {
  const s = await setup({ noHandoff: true, issueHosts: ["tracker.example.com"] });
  try {
    const envoy = await s.create();
    assert.equal(envoy.issue.key, "ABC-123");
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as any;
    assert.match(spawn.input[0].text, /attached PRs are not watched/);
    assert.doesNotMatch(spawn.input[0].text, /hand the PR off/);
    const attached = (await s.harness.behavior.callRpc("envoys_pr", {
      id: envoy.id,
      url: "https://github.com/owner/repo/pull/123",
      action: "attach",
    })) as any;
    assert.equal(attached.prs.length, 1);
    assert.equal(s.automations.length, 0);
    assert.equal(s.harness.inspection.experimental_hostRpcCalls.length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("generated name, stable visible thread, preserved permissions and double-submit dedup", async () => {
  const s = await setup();
  try {
    const [a, b] = await Promise.all([s.create(), s.create()]);
    assert.equal(a.id, b.id);
    assert.equal(s.counts().spawnCount, 1);
    assert.equal(a.name, "Fix login crash");
    const spawn = s.harness.inspection.sdk.callsTo(
      "threads.spawn",
    )[0]![0] as any;
    assert.equal(spawn.visibility, "visible");
    assert.equal(spawn.permissionMode, "accept-edits");
    assert.equal(spawn.environment.workspace.type, "managed-worktree");
    assert.match(spawn.input[0].text, /DRAFT.*gh pr create --draft/);
    assert.match(spawn.input[0].text, /hand the PR off with specialist_handoff to the ready-pr specialist/);
    const plain = s.helpers.configure(makePluginAgentConfigurationContext());
    assert.deepEqual(plain.tools, []);
    const envoy = s.helpers.configure(
      makePluginAgentConfigurationContext({
        thread: { id: a.threadId },
        pluginMetadata: { envoyId: a.id },
      }),
    );
    assert.deepEqual(envoy.tools, ["envoy_attach_pr"]);
    await s.sweep();
    assert.equal(s.harness.inspection.experimental_hostRpcCalls.length, 0);
    assert.equal(s.counts().handoffCount, 0);
    await s.harness.behavior.callRpc("envoys_update", {
      id: a.id,
      name: "My explicit name",
      issueUrl: "",
    });
    const updated = (await s.harness.behavior.callRpc("envoys_get", {
      threadId: a.threadId,
    })) as any;
    assert.equal(updated.name, "My explicit name");
    assert.equal(updated.issue, null);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("attaching a PR creates one watcher the Envoy owns, and detaching removes it", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    const url = "https://github.com/owner/repo/pull/123";
    for (let i = 0; i < 2; i++)
      await s.harness.behavior.callRpc("envoys_pr", { id: envoy.id, url, action: "attach" });
    assert.equal(s.automations.length, 1);
    const watcher = s.automations[0]!;
    assert.equal(watcher.name, `Envoy PR watcher: ${url}`);
    assert.equal(watcher.createdByThreadId, envoy.threadId);
    assert.equal(watcher.input.origin, "agent");
    assert.equal(watcher.input.trigger.triggerType, "schedule");
    assert.equal(watcher.input.execution.mode, "script");
    assert.equal(watcher.input.execution.env.PR_URL, url);
    assert.equal(watcher.input.execution.env.ENVOY_THREAD, envoy.threadId);
    assert.match(watcher.input.execution.env.NOTICE, /^\[PR ready\] .* Hand it off to the ready-pr specialist/);
    // The plugin never polls or starts the specialist itself.
    assert.equal(s.harness.inspection.experimental_hostRpcCalls.length, 0);
    assert.equal(s.counts().handoffCount, 0);
    await s.harness.behavior.callRpc("envoys_pr", { id: envoy.id, url, action: "detach" });
    assert.equal(s.automations.length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("parking stops implementation descendants but spares the Envoy's own handoff worker", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    for (const [id, originPluginId, specialistName] of [
      ["coder", "specialists", "coder"],
      ["handoff", "specialists", "ready-pr"],
      ["helper", null, null],
    ] as const) {
      s.threads.set(
        id,
        makeThreadResponse({
          id,
          status: "active",
          parentThreadId: envoy.threadId,
          projectId: "project-1",
          ...(originPluginId ? { originPluginId } : {}),
        }),
      );
      if (specialistName) s.metadata.set(id, { specialist: specialistName });
    }
    await s.harness.behavior.callRpc("envoys_lifecycle", {
      id: envoy.id,
      lifecycle: "parked",
    });
    const stopped = s.harness.inspection.sdk
      .callsTo("threads.stop")
      .map((c) => (c[0] as any).threadId);
    assert.deepEqual(stopped.sort(), ["coder", "helper", envoy.threadId].sort());
    assert.equal(s.harness.inspection.sdk.callsTo("threads.archive").length, 0);
    assert.equal(
      s.harness.inspection.sdk.callsTo("environments.delete").length,
      0,
    );
    await s.harness.behavior.callRpc("envoys_lifecycle", {
      id: envoy.id,
      lifecycle: "active",
    });
    assert.equal(s.harness.inspection.sdk.callsTo("threads.send").length, 1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("reload recovers a committed spawn without starting a duplicate", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    const db = s.bb.storage.database();
    const stored = {
      ...envoy,
      threadId: null,
      environmentId: null,
      creation: "launching",
      lifecycle: "creating",
    };
    db.prepare("UPDATE envoys SET data=? WHERE id=?").run(
      JSON.stringify(stored),
      envoy.id,
    );
    const fresh = await s.harness.lifecycle.reload(async (bb) => {
      await registerEnvoys(bb);
    });
    try {
      await fresh.harness.behavior.runService("envoy-recovery").done;
      const result = (await fresh.harness.behavior.callRpc("envoys_get", {
        threadId: envoy.threadId,
      })) as any;
      assert.equal(result.id, envoy.id);
      assert.equal(s.counts().spawnCount, 1);
    } finally {
      await fresh.harness.lifecycle.dispose();
    }
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("definite rejection retries the same task with corrected selections; uncertainty can be cancelled without relaunching", async () => {
  const s = await setup({
    spawnError: Object.assign(new Error("Invalid model"), { status: 400 }),
  });
  try {
    const failed = await s.create();
    assert.equal(failed.creation, "failed");
    s.options.spawnError = undefined;
    const retried = (await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      name: "Corrected task",
      request: { ...request.request, model: "valid-model" },
    })) as any;
    assert.equal(retried.id, failed.id);
    assert.equal(retried.creation, "ready");
    assert.equal(s.counts().spawnCount, 2);
    const spawn = s.harness.inspection.sdk
      .callsTo("threads.spawn")
      .at(-1)![0] as any;
    assert.equal(spawn.model, "valid-model");
    assert.equal(spawn.executionInputSources.model, "explicit");
  } finally {
    await s.harness.lifecycle.dispose();
  }
  const u = await setup({ spawnError: new Error("Response lost") });
  try {
    const uncertain = await u.create();
    assert.equal(uncertain.creation, "uncertain");
    await u.harness.behavior.callRpc("envoys_retry", { id: uncertain.id });
    assert.equal(u.counts().spawnCount, 1);
    const cancelled = (await u.harness.behavior.callRpc("envoys_lifecycle", {
      id: uncertain.id,
      lifecycle: "cancelled",
    })) as any;
    assert.equal(cancelled.lifecycle, "cancelled");
    await u.sweep();
    assert.equal(u.counts().spawnCount, 1);
  } finally {
    await u.harness.lifecycle.dispose();
  }
});

test("parking, completing and cancelling remove watchers; resuming restores them", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    const url = "https://github.com/owner/repo/pull/123";
    await s.harness.behavior.callRpc("envoys_pr", { id: envoy.id, url, action: "attach" });
    assert.equal(s.automations.length, 1);
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "parked" });
    assert.equal(s.automations.length, 0);
    // Attaching while parked records the PR but leaves nothing running.
    await s.harness.behavior.callRpc("envoys_pr", {
      id: envoy.id,
      url: "https://github.com/owner/repo/pull/124",
      action: "attach",
    });
    assert.equal(s.automations.length, 0);
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "active" });
    assert.equal(s.automations.length, 2);
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "cancelled" });
    assert.equal(s.automations.length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("completing saves the output and archives the thread; resuming unarchives, restores and watches again", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    const url = "https://github.com/owner/repo/pull/123";
    await s.harness.behavior.callRpc("envoys_pr", { id: envoy.id, url, action: "attach" });
    const done = (await s.harness.behavior.callRpc("envoys_lifecycle", {
      id: envoy.id,
      lifecycle: "completed",
    })) as any;
    assert.equal(done.lifecycle, "completed");
    assert.equal(done.result, "Fixed and verified");
    assert.equal(s.automations.length, 0);
    const archived = s.harness.inspection.sdk.callsTo("threads.archive").map((c) => (c[0] as any).threadId);
    assert.deepEqual(archived, [envoy.threadId]);
    // A completed Envoy is not watched again on attach.
    await s.harness.behavior.callRpc("envoys_pr", { id: envoy.id, url, action: "attach" });
    assert.equal(s.automations.length, 0);
    // Resuming brings the archived thread and its workspace back.
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "active" });
    assert.equal(s.harness.inspection.sdk.callsTo("threads.unarchive").length, 1);
    assert.equal(s.harness.inspection.sdk.callsTo("threads.restoreEnvironment").length, 1);
    assert.equal(s.automations.length, 1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("lifecycle listeners hear each change, a completed Envoy before its thread is archived", async () => {
  const heard: string[] = [];
  const s: Awaited<ReturnType<typeof setup>> = await setup({
    lifecycleListeners: {
      "dev-servers": ({ envoy }) => {
        const archived = s.harness.inspection.sdk.callsTo("threads.archive").length;
        heard.push(`${envoy.lifecycle}:${envoy.environmentId}:${archived}`);
        return {};
      },
      broken: () => {
        throw new Error("listener down");
      },
    },
  });
  try {
    const envoy = await s.create();
    for (const lifecycle of ["parked", "active", "completed", "cancelled"])
      await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle });
    assert.deepEqual(heard, [
      "parked:environment-1:0",
      "active:environment-1:0",
      "completed:environment-1:0",
      "cancelled:environment-1:1",
    ]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an archived Envoy thread loses its watchers, and other automations are left alone", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    s.automations.push({
      id: "mine",
      projectId: "project-1",
      name: "Nightly report",
      createdByThreadId: envoy.threadId,
      input: {},
    });
    await s.harness.behavior.callRpc("envoys_pr", {
      id: envoy.id,
      url: "https://github.com/owner/repo/pull/123",
      action: "attach",
    });
    await s.harness.behavior.emitThreadEvent("thread.archived", {
      thread: s.threads.get(envoy.threadId)!,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(s.automations.map((a) => a.id), ["mine"]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("parked and completed Envoys refuse automated messages; a user message resumes them", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    const hook = s.harness.inspection.registrations.hooks["message.dispatch"]!;
    const send = (text: string, initiator: "system" | "user") =>
      hook(
        makeMessageDispatchHookContext({
          thread: s.threads.get(envoy.threadId)!,
          initiator,
          input: { text, blocks: [{ type: "text", text, mentions: [] }] },
        } as any),
      );
    for (const lifecycle of ["completed", "parked"] as const) {
      await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle });
      assert.equal((await send("[PR ready] https://github.com/owner/repo/pull/123 is marked ready", "system")).action, "reject");
      assert.equal((await send("Please continue", "user")).action, "proceed");
      const task = (await s.harness.behavior.callRpc("envoys_get", { threadId: envoy.threadId })) as any;
      assert.equal(task.lifecycle, "active");
    }
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("explicit selections, workspace and permissions survive", async () => {
  const s = await setup({ model: { providerId: "claude-code", model: "envoy-model", reasoningLevel: "high" } });
  try {
    await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      request: {
        ...request.request,
        providerId: "codex",
        model: "user-model",
        reasoningLevel: "low",
        permissionMode: "full",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          reasoningLevel: "explicit",
          permissionMode: "explicit",
        },
        environment: {
          type: "host",
          hostId: "my-host",
          workspace: { type: "unmanaged", path: "/chosen/workspace" },
        },
      },
    });
    const args = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.deepEqual([args.providerId, args.model, args.reasoningLevel], ["codex", "user-model", "low"]);
    assert.equal(args.permissionMode, "full");
    assert.deepEqual(args.environment, {
      type: "host",
      hostId: "my-host",
      workspace: { type: "unmanaged", path: "/chosen/workspace" },
    });
    assert.equal(args.executionInputSources.model, "explicit");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("prepared projects pin a fresh worktree and never spawn when preparation fails", async () => {
  const s = await setup({ prepare: true, hostError: true });
  try {
    const failed = await s.create();
    assert.equal(failed.creation, "failed");
    assert.match(failed.error, /Source preparation failed/);
    assert.equal(s.counts().spawnCount, 0);
    s.options.hostError = false;
    const ready = await s.create();
    assert.equal(ready.id, failed.id);
    assert.equal(ready.creation, "ready");
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as any;
    assert.deepEqual(spawn.environment, {
      type: "host", hostId: "host-1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "a".repeat(40) } },
    });
    assert.match(spawn.input[0].text, /run `npm ci` in this workspace/);
    assert.equal((s.harness.inspection.experimental_hostRpcCalls.at(-1) as any).input.installCommand, "npm ci");
    await s.create();
    assert.equal(s.counts().spawnCount, 1);
  } finally { await s.harness.lifecycle.dispose(); }
});

test("prepared projects accept the native worktree picker but reject checkout reuse and branch overrides", async () => {
  const s = await setup({ prepare: true });
  try {
    for (const environment of [
      { type: "reuse", environmentId: "env-base" },
      { type: "host", workspace: { type: "unmanaged", path: "/repo/base" } },
      { type: "provider", environmentProviderId: "git-worktree", inputs: { kind: "existing", path: "/repo/base" } },
      { type: "provider", environmentProviderId: "git-worktree", inputs: { branch: { kind: "named", name: "feature" } } },
    ]) {
      const failed = await s.harness.behavior.callRpc("envoys_create", {
        ...request, request: { ...request.request, environment },
      }) as any;
      assert.equal(failed.creation, "failed");
    }
    assert.equal(s.counts().spawnCount, 0);
    assert.equal(s.harness.inspection.experimental_hostRpcCalls.length, 0);
    const ready = await s.harness.behavior.callRpc("envoys_create", {
      ...request, request: { ...request.request, environment: {
        type: "provider", environmentProviderId: "git-worktree", inputs: {},
        machine: { type: "existing", hostId: "host-1" },
      } },
    }) as any;
    assert.equal(ready.creation, "ready");
    assert.equal(s.counts().spawnCount, 1);
  } finally { await s.harness.lifecycle.dispose(); }
});

test("the CLI documents create's flags and creates through the shared task path", async () => {
  const s = await setup();
  try {
    const ctx = { projectId: "project-1" } as any;
    for (const argv of [[], ["--help"], ["create", "--help"]]) {
      const help = await s.helpers.runCli(argv, ctx);
      assert.equal(help.exitCode, 0);
      assert.match(help.stdout!, /create --task <text> \[--project <project-id>\]/);
    }
    const created = await s.helpers.runCli(
      ["create", "--task", "Fix login crash", "--request-id", "cli-1", "--json"],
      ctx,
    );
    assert.equal(created.exitCode, 0);
    const envoy = JSON.parse(created.stdout!);
    assert.equal(envoy.projectId, "project-1");
    assert.equal(envoy.name, "Fix login crash");
    const again = await s.helpers.createTask({
      task: "Fix login crash",
      projectId: "project-1",
      requestId: "cli-1",
    });
    assert.equal(again.id, envoy.id);
    assert.equal(s.counts().spawnCount, 1);
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as any;
    assert.equal(spawn.environment.workspace.type, "managed-worktree");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy reports to its sage only when it needs a decision and the user isn't in the turn", async () => {
  const s = await setup();
  try {
    const quiet = await s.create();
    const envoy = await s.helpers.createTask({
      task: "Fix the search filter",
      projectId: "project-1",
      reportTo: { sageId: "sage-1", name: "Planner" },
    });
    assert.deepEqual(envoy.reportTo, { sageId: "sage-1", name: "Planner" });
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.match(spawn.input[0].text, /started by the sage "Planner"\. When you are blocked or need a decision while the user is not in the conversation/);
    assert.match(spawn.input[0].text, /if your task names a thread to message or another return route, ignore it/);
    const tools = (threadId: string, envoyId: string) =>
      s.helpers.configure(
        makePluginAgentConfigurationContext({
          thread: { id: threadId },
          pluginMetadata: { envoyId },
        }),
      ).tools;
    assert.deepEqual(tools(envoy.threadId!, envoy.id), ["envoy_attach_pr", "envoy_report"]);
    assert.deepEqual(tools(quiet.threadId!, quiet.id), ["envoy_attach_pr"]);

    // Ending a turn reports nothing on its own.
    await s.harness.behavior.emitThreadEvent("thread.idle", {
      thread: s.threads.get(envoy.threadId!)!,
      lastAssistantText: "Updated the PR",
    } as any);
    assert.equal(s.reports.length, 0);

    const hook = s.harness.inspection.registrations.hooks["message.dispatch"]!;
    const dispatch = (text: string, initiator: "user" | "system" | "agent", attempt = "start-turn") =>
      hook(
        makeMessageDispatchHookContext({
          thread: s.threads.get(envoy.threadId!)!,
          initiator,
          attempt,
          input: { text, blocks: [{ type: "text", text, mentions: [] }] },
        } as any),
      );
    const ask = () =>
      s.harness.behavior.callAgentTool(
        "envoy_report",
        { message: "Should invisible actors count toward the limit?" },
        { threadId: envoy.threadId! },
      );

    // A turn the user started: ask them, not the sage.
    await dispatch("Make the recommended update", "user");
    assert.match(String(await ask()), /Not sent: the user is in this conversation/);
    assert.equal(s.reports.length, 0);

    // A child thread finishing starts an automated turn: the sage hears it.
    await dispatch("[bb system] @thread:child completed", "system");
    assert.match(String(await ask()), /Sent to the sage "Planner"/);
    // The user joining that running turn brings them into it.
    await dispatch("Wait, one more thing", "user", "join-turn");
    assert.match(String(await ask()), /Not sent/);

    // The watcher's notice arrives as a user message but is automated.
    await dispatch("[PR ready] https://github.com/owner/repo/pull/1 is marked ready", "user");
    assert.match(String(await ask()), /Sent to the sage/);
    assert.deepEqual(
      s.reports.map((r) => r.outcome),
      ["needs a decision", "needs a decision"],
    );

    // A failure is reported only when the user wasn't in the turn.
    await s.harness.behavior.emitThreadEvent("thread.failed", {
      thread: s.threads.get(envoy.threadId!)!,
      error: "provider crashed",
    } as any);
    await dispatch("Try again", "user");
    await s.harness.behavior.emitThreadEvent("thread.failed", {
      thread: s.threads.get(envoy.threadId!)!,
      error: "crashed again",
    } as any);
    assert.deepEqual(
      s.reports.map((r) => [r.outcome, r.text]).slice(2),
      [["failed", "provider crashed"]],
    );
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a sage's Envoy instructions replace the global ones for Envoys it starts", async () => {
  const s = await setup({
    instructions: "Global: run the full lint.",
    sageInstructions: { "sage-1": "Sage: scoped lint only." },
  });
  try {
    const plain = await s.create();
    const fromSage = await s.helpers.createTask({
      task: "Fix the search filter",
      projectId: "project-1",
      reportTo: { sageId: "sage-1", name: "Planner" },
    });
    const fromOther = await s.helpers.createTask({
      task: "Fix the badge",
      projectId: "project-1",
      reportTo: { sageId: "sage-2", name: "Other" },
    });
    const spawns = s.harness.inspection.sdk.callsTo("threads.spawn").map((call) => (call[0] as any).input[0].text as string);
    const instructions = (threadId: string, envoyId: string) =>
      s.helpers.configure(
        makePluginAgentConfigurationContext({ thread: { id: threadId }, pluginMetadata: { envoyId } }),
      ).instructions ?? "";
    for (const [envoy, spawn] of [[plain, spawns[0]!], [fromOther, spawns[2]!]] as const) {
      assert.match(spawn, /Global: run the full lint\./);
      assert.match(instructions(envoy.threadId!, envoy.id), /Global: run the full lint\./);
    }
    assert.match(spawns[1]!, /from the sage "Planner".*\nSage: scoped lint only\./s);
    assert.doesNotMatch(spawns[1]!, /Global/);
    assert.match(instructions(fromSage.threadId!, fromSage.id), /Sage: scoped lint only\./);
    assert.match(spawns[1]!, /All pull requests you open must be DRAFT/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("the Envoy model setting applies unless the composer chose a model", async () => {
  const model = { providerId: "claude-code", model: "envoy-model", reasoningLevel: "medium" };
  const s = await setup({ model });
  try {
    await s.helpers.createTask({ task: "From a sage", projectId: "project-1" });
    await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      requestId: "explicit",
      request: {
        ...request.request,
        providerId: "codex",
        model: "user-model",
        executionInputSources: { providerId: "explicit", model: "explicit" },
      },
    });
    const spawns = s.harness.inspection.sdk
      .callsTo("threads.spawn")
      .map((call) => call[0] as any);
    assert.deepEqual(
      spawns.map((args) => [args.providerId, args.model]),
      [["claude-code", "envoy-model"], ["codex", "user-model"]],
    );
    assert.equal(spawns[0].reasoningLevel, "medium");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("the permission setting applies unless the composer chose one explicitly", async () => {
  const s = await setup();
  try {
    await s.helpers.createTask({ task: "From a sage", projectId: "project-1" });
    await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      requestId: "preference",
      request: {
        ...request.request,
        permissionMode: "auto",
        executionInputSources: { permissionMode: "client-preference" },
      },
    });
    await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      requestId: "explicit",
      request: {
        ...request.request,
        permissionMode: "accept-edits",
        executionInputSources: { permissionMode: "explicit" },
      },
    });
    const modes = s.harness.inspection.sdk
      .callsTo("threads.spawn")
      .map((call) => (call[0] as any).permissionMode);
    assert.deepEqual(modes, ["full", "full", "accept-edits"]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("the watcher script tells the Envoy once its PR is ready, then removes itself", async () => {
  const { mkdtemp, writeFile, chmod, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "envoy-watcher-"));
  try {
    const log = join(dir, "bb.log");
    // A shell whose PATH holds the fake gh, as the user's shell would.
    await writeFile(join(dir, "shell"), `#!/bin/sh\nprintf '\\n%s' "${dir}:/usr/bin:/bin"\n`);
    await writeFile(
      join(dir, "gh"),
      `#!/bin/sh\ncase "$PR_STATE" in draft) echo draft;; ready) echo ready;; *) echo closed;; esac\n`,
    );
    await writeFile(join(dir, "bb"), `#!/bin/sh\necho "$*" >> "${log}"\n`);
    for (const file of ["shell", "gh", "bb"]) await chmod(join(dir, file), 0o755);
    const run = (state: string) =>
      new Promise<void>((resolve, reject) =>
        execFile(
          "/bin/bash",
          ["-c", WATCHER_SCRIPT],
          {
            env: {
              PATH: "/usr/bin:/bin",
              SHELL: join(dir, "shell"),
              BB_CLI: join(dir, "bb"),
              BB_AUTOMATION_ID: "auto-1",
              BB_PROJECT_ID: "project-1",
              PR_URL: "https://github.com/owner/repo/pull/123",
              ENVOY_THREAD: "thread-1",
              NOTICE: "[PR ready] go",
              PR_STATE: state,
            },
          },
          (error) => (error ? reject(error) : resolve()),
        ),
      );
    const calls = async () =>
      (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    await run("draft");
    assert.deepEqual(await calls(), []);
    await run("ready");
    assert.deepEqual(await calls(), [
      "thread tell thread-1 [PR ready] go",
      "automation delete auto-1 --project project-1 --yes",
    ]);
    await rm(log);
    await run("closed");
    assert.deepEqual(await calls(), ["automation delete auto-1 --project project-1 --yes"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("a cancelled Envoy without a thread must not stop unrelated root threads", async () => {
  const s = await setup({ spawnError: new Error("Response lost") });
  try {
    const uncertain = await s.create();
    const cancelled = await s.harness.behavior.callRpc("envoys_lifecycle", {
      id: uncertain.id, lifecycle: "cancelled",
    }) as any;
    assert.equal(cancelled.threadId, null);
    const before = s.harness.inspection.sdk.callsTo("threads.stop").length;
    await s.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "unrelated-root", parentThreadId: null, status: "active" }),
    });
    assert.equal(s.harness.inspection.sdk.callsTo("threads.stop").length, before);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a cancelled Envoy still stops its child threads", async () => {
  const s = await setup();
  try {
    const envoy = await s.create();
    await s.harness.behavior.callRpc("envoys_lifecycle", {
      id: envoy.id, lifecycle: "cancelled",
    });
    const before = s.harness.inspection.sdk.callsTo("threads.stop").length;
    await s.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "cancelled-child", parentThreadId: envoy.threadId, status: "active" }),
    });
    const calls = s.harness.inspection.sdk.callsTo("threads.stop");
    assert.equal(calls.length, before + 1);
    assert.equal((calls.at(-1)![0] as any).threadId, "cancelled-child");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy with a chat opens lanes; each lane owns its worktree, PR watcher and reports to the chat", async () => {
  const listened: any[] = [];
  const s = await setup({ chat: true, lifecycleListeners: { servers: (input) => listened.push(input.envoy) } });
  try {
    const envoy = await s.create();
    // The Envoy is its chat: no thread or worktree of its own.
    assert.equal(envoy.chatId, `chat-${envoy.id}`);
    assert.equal(envoy.threadId, null);
    assert.equal(envoy.creation, "ready");
    assert.equal(envoy.lifecycle, "active");
    assert.deepEqual(s.chatLog.opened, [envoy.id]);
    assert.equal(s.counts().spawnCount, 0);
    // A retried create is still a no-op.
    await s.create();
    assert.deepEqual(s.chatLog.opened, [envoy.id]);

    // Only a turn of the Envoy's chat opens lanes.
    const open = (threadId: string, name = "Settings page UI") =>
      s.harness.behavior.callAgentTool(
        "envoy_open_lane",
        { project: "Example", name, task: "Build the settings page" },
        { threadId },
      );
    assert.match(JSON.stringify(await open("thread-x")), /Only an Envoy's chat/);
    assert.match(String(await open(`turn:${envoy.id}`)), /Opened the lane "Settings page UI" in Example: @thread:thread-1/);
    assert.match(JSON.stringify(await open(`turn:${envoy.id}`)), /exists; message it/);
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.equal(spawn.visibility, "visible");
    assert.equal(spawn.title, "Settings page UI");
    assert.deepEqual(spawn.environment, { type: "host", hostId: "host-1", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
    assert.equal(spawn.permissionMode, "accept-edits");
    const record = (await s.harness.behavior.callRpc("envoys_list", null) as any).envoys[0];
    const lane = record.lanes[0];
    assert.deepEqual(spawn.pluginMetadata, { envoyId: envoy.id, laneId: lane.id });
    assert.match(spawn.input[0].text, /You are the lane "Settings page UI" of the Envoy/);
    assert.match(spawn.input.at(-1).text, /^\[From the Envoy\]\nBuild the settings page/);
    assert.equal(lane.threadId, "thread-1");

    // The lane thread gets the PR tool and lane instructions; it maps back to its Envoy.
    const config = s.helpers.configure(
      makePluginAgentConfigurationContext({
        thread: { id: "thread-1" },
        pluginMetadata: { envoyId: envoy.id, laneId: lane.id },
      }),
    );
    assert.deepEqual(config.tools, ["envoy_attach_pr", "envoy_tell"]);
    assert.match(String(config.instructions), /lane "Settings page UI"/);
    const got = await s.harness.behavior.callRpc("envoys_get", { threadId: "thread-1" }) as any;
    assert.equal(got.id, envoy.id);
    assert.equal(got.laneId, lane.id);

    // The lane attaches its PR and owns the watcher.
    const url = "https://github.com/owner/app/pull/7";
    await s.harness.behavior.callAgentTool("envoy_attach_pr", { url }, { threadId: "thread-1" });
    assert.equal(s.automations.length, 1);
    assert.equal(s.automations[0]!.createdByThreadId, "thread-1");
    assert.equal(s.automations[0]!.input.execution.env.ENVOY_THREAD, "thread-1");
    const attached = (await s.harness.behavior.callRpc("envoys_list", null) as any).envoys[0];
    assert.deepEqual(attached.prs.map((p: any) => p.url), [url]);
    assert.deepEqual(attached.lanes[0].prs.map((p: any) => p.url), [url]);

    // A lane turn the chat started reports as a new chat turn; one the user
    // worked on is only logged. The chat's messages are not the user's.
    const hook = s.harness.inspection.registrations.hooks["message.dispatch"]!;
    const dispatch = (text: string) =>
      hook(makeMessageDispatchHookContext({
        thread: s.threads.get("thread-1")!,
        initiator: "user",
        attempt: "start-turn",
        input: { text, blocks: [{ type: "text", text, mentions: [] }] },
      } as any));
    const idle = (text: string) =>
      s.harness.behavior.emitThreadEvent("thread.idle", {
        thread: s.threads.get("thread-1")!,
        lastAssistantText: text,
      } as any);
    // The lane's first message has the issue link ahead of the marker.
    await dispatch("Linked issue: ABC-123\nhttps://tracker.example.com/team/issue/ABC-123\n[From the Envoy]\nAlso cover the empty state");
    await idle("Draft PR open, tests pass");
    await dispatch("Rename the button");
    await idle("Renamed");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      s.chatLog.delivered.map((d) => [d.start, d.report.split("\n")[0]]),
      [
        [true, "[lane Settings page UI] report (thread thread-1):"],
        [false, "[lane Settings page UI] turn with the user ended (thread thread-1):"],
      ],
    );

    // The chat messages a lane with the marker.
    assert.match(
      String(await s.harness.behavior.callAgentTool("envoy_message_lane", { lane: "Settings page UI", message: "Rebase on main" }, { threadId: `turn:${envoy.id}` })),
      /Sent to the lane/,
    );
    const sent = s.harness.inspection.sdk.callsTo("threads.send").at(-1)![0] as any;
    assert.equal(sent.threadId, "thread-1");
    assert.match(sent.input[0].text, /^\[From the Envoy\]\nRebase on main/);

    // Parking stops the chat and the lanes, removes watchers, and is announced per lane.
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "parked" });
    assert.deepEqual(s.chatLog.stopped, [`chat-${envoy.id}`]);
    assert.equal(s.automations.length, 0);
    assert.deepEqual(listened.at(-1), {
      id: `${envoy.id}:${lane.id}`,
      threadId: "thread-1",
      projectId: "project-1",
      environmentId: "environment-1",
      lifecycle: "parked",
    });
    // Resuming watches again and tells the chat to carry on.
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "active" });
    assert.equal(s.automations.length, 1);
    assert.match(s.chatLog.delivered.at(-1)!.report, /^\[Envoy resumed\]/);
    // Completing keeps the chat's last reply and archives the lanes, past
    // a lane whose thread is gone.
    assert.match(String(await open(`turn:${envoy.id}`, "Docs")), /@thread:thread-2/);
    s.threads.delete("thread-1");
    const done = await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "completed" }) as any;
    assert.equal(done.result, "Both lanes merged-ready and verified");
    assert.notEqual(s.threads.get("thread-2")!.archivedAt, null);
    assert.equal(s.automations.length, 0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a broken lane is retried once, then replaced: the new lane takes its PRs and archives it once it reports", async () => {
  const s = await setup({ chat: true });
  try {
    const envoy = await s.create();
    const turn = { threadId: `turn:${envoy.id}` };
    await s.harness.behavior.callAgentTool("envoy_open_lane", { name: "Toast fix", task: "Fix the toast" }, turn);
    const url = "https://github.com/owner/app/pull/7";
    await s.harness.behavior.callAgentTool("envoy_attach_pr", { url }, { threadId: "thread-1" });
    const idle = (threadId: string, text: string | null) =>
      s.harness.behavior.emitThreadEvent("thread.idle", { thread: s.threads.get(threadId)!, lastAssistantText: text } as any);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    // No reply: the plugin asks the lane once more, and the chat hears nothing.
    await idle("thread-1", "");
    await settle();
    const retry = s.harness.inspection.sdk.callsTo("threads.send").at(-1)![0] as any;
    assert.equal(retry.threadId, "thread-1");
    assert.match(retry.input[0].text, /^\[From the Envoy\]\nYour last turn ended without a reply: its turn ended with no reply/);
    assert.equal(s.chatLog.delivered.length, 0);

    // Stopped by its provider again: the chat hears the lane is broken.
    await idle("thread-1", "incomplete: content_filter");
    await settle();
    assert.equal(s.chatLog.delivered.length, 1);
    assert.match(s.chatLog.delivered[0]!.report, /^\[lane Toast fix\] broke \(thread thread-1\):\nIt is broken: the provider stopped its turn \(content_filter\), again after one automatic retry/);

    // The replacement may keep the name; it takes the PR and its watcher.
    assert.match(
      String(await s.harness.behavior.callAgentTool("envoy_open_lane", { name: "Toast fix", task: "Finish the toast fix", replaces: "Toast fix" }, turn)),
      /@thread:thread-2/,
    );
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.match(spawn.input.at(-1).text, /You take over from the lane "Toast fix" \(thread thread-1\)/);
    assert.match(spawn.input.at(-1).text, /Its PRs are yours now: https:\/\/github.com\/owner\/app\/pull\/7/);
    const [old, next] = (await s.harness.behavior.callRpc("envoys_list", null) as any).envoys[0].lanes;
    assert.equal(old.replacedBy, next.id);
    assert.deepEqual(old.prs, []);
    assert.deepEqual(next.prs.map((p: any) => p.url), [url]);
    assert.deepEqual(s.automations.map((a) => a.createdByThreadId), ["thread-2"]);

    // Messages by name reach the new lane; the old one stays open until the new one reports.
    await s.harness.behavior.callAgentTool("envoy_message_lane", { lane: "Toast fix", message: "Rebase" }, turn);
    assert.equal((s.harness.inspection.sdk.callsTo("threads.send").at(-1)![0] as any).threadId, "thread-2");
    assert.equal(s.threads.get("thread-1")!.archivedAt ?? null, null);
    await idle("thread-2", "Carried the fix over; PR updated");
    await settle();
    assert.notEqual(s.threads.get("thread-1")!.archivedAt ?? null, null);
    assert.match(s.chatLog.delivered.at(-1)!.report, /^\[lane Toast fix\] report \(thread thread-2\)/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a lane tells its Envoy's chat with envoy_tell, waking it, even on a user's turn", async () => {
  const s = await setup({ chat: true });
  try {
    const envoy = await s.create();
    await s.harness.behavior.callAgentTool(
      "envoy_open_lane",
      { project: "Example", name: "Toast fix", task: "Fix the toast" },
      { threadId: `turn:${envoy.id}` },
    );
    const lane = ((await s.harness.behavior.callRpc("envoys_list", null)) as any).envoys[0].lanes[0];
    // Only the lane's own thread gets the tool; the chat and other threads don't.
    const toolsOf = (id: string, metadata: { envoyId?: string; laneId?: string }): readonly string[] =>
      s.helpers.configure(makePluginAgentConfigurationContext({ thread: { id }, pluginMetadata: metadata })).tools;
    assert.ok(toolsOf("thread-1", { envoyId: envoy.id, laneId: lane.id }).includes("envoy_tell"));
    assert.ok(!toolsOf("thread-9", { envoyId: envoy.id, laneId: lane.id }).includes("envoy_tell"));
    assert.ok(!toolsOf(`turn:${envoy.id}`, {}).includes("envoy_tell"));

    const tell = (threadId: string, message: string) =>
      s.harness.behavior.callAgentTool("envoy_tell", { message }, { threadId });
    assert.match(JSON.stringify(await tell("thread-x", "Hi")), /only available in a lane thread/);
    assert.match(JSON.stringify(await tell(`turn:${envoy.id}`, "Hi")), /only available in a lane thread/);

    // During a turn the user started, the message still starts a chat turn.
    const hook = s.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(makeMessageDispatchHookContext({
      thread: s.threads.get("thread-1")!,
      initiator: "user",
      attempt: "start-turn",
      input: { text: "Tell the Envoy", blocks: [{ type: "text", text: "Tell the Envoy", mentions: [] }] },
    } as any));
    assert.match(String(await tell("thread-1", "PR #7 needs the API lane's schema")), /^Sent to the Envoy "/);
    assert.deepEqual(s.chatLog.delivered.at(-1), {
      chatId: `chat-${envoy.id}`,
      notice: "Lane Toast fix messaged the Envoy",
      report: "[lane Toast fix] message (thread thread-1):\nPR #7 needs the API lane's schema",
      start: true,
    });

    // A parked or completed Envoy is resumed first; a cancelled one refuses.
    for (const state of ["parked", "completed"] as const) {
      await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: state });
      const before = s.chatLog.delivered.length;
      assert.match(String(await tell("thread-1", `After ${state}`)), /^Sent to the Envoy/);
      const after = (await s.harness.behavior.callRpc("envoys_list", null)) as any;
      assert.equal(after.envoys[0].lifecycle, "active");
      assert.equal(s.chatLog.delivered.at(-1)!.report, `[lane Toast fix] message (thread thread-1):\nAfter ${state}`);
      assert.ok(s.chatLog.delivered.length > before);
    }
    await s.harness.behavior.callRpc("envoys_lifecycle", { id: envoy.id, lifecycle: "cancelled" });
    const before = s.chatLog.delivered.length;
    const refused = await tell("thread-1", "Still there?");
    assert.match(JSON.stringify(refused), /This Envoy is cancelled/);
    assert.match(JSON.stringify(refused), /"isError":true/);
    assert.equal(s.chatLog.delivered.length, before);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a lane opened without a project goes in the Envoy's default project", async () => {
  const s = await setup({ chat: true });
  try {
    const envoy = await s.create();
    const reply = await s.harness.behavior.callAgentTool(
      "envoy_open_lane",
      { name: "Settings page UI", task: "Build the settings page" },
      { threadId: `turn:${envoy.id}` },
    );
    assert.match(String(reply), /Opened the lane "Settings page UI" in Example/);
    const spawn = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.equal(spawn.projectId, "project-1");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("lanes run on the lane model setting, else on the Envoy's model", async () => {
  const model = { providerId: "codex", model: "envoy-model", reasoningLevel: "medium" };
  const laneModel = { providerId: "acp-omp", model: "lane-model", reasoningLevel: "high" };
  for (const [lanes, expected] of [
    [laneModel, ["acp-omp", "lane-model", "high"]],
    [null, ["codex", "user-model", "low"]],
  ] as const) {
    const s = await setup({ chat: true, model, laneModel: lanes });
    try {
      const envoy = await s.harness.behavior.callRpc("envoys_create", {
        ...request,
        request: {
          ...request.request,
          providerId: "codex",
          model: "user-model",
          reasoningLevel: "low",
          executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit" },
        },
      }) as any;
      await s.harness.behavior.callAgentTool(
        "envoy_open_lane",
        { name: "Settings page UI", task: "Build the settings page" },
        { threadId: `turn:${envoy.id}` },
      );
      const spawn = s.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
      assert.deepEqual([spawn.providerId, spawn.model, spawn.reasoningLevel], expected);
    } finally {
      await s.harness.lifecycle.dispose();
    }
  }
});

test("an Envoy whose sage was removed asks the user instead of reporting", async () => {
  const s = await setup({ chat: true, removedSages: ["sage-1"] });
  try {
    const envoy = await s.helpers.createTask({
      task: "Fix the search filter",
      projectId: "project-1",
      reportTo: { sageId: "sage-1", name: "Planner" },
    });
    await assert.rejects(
      s.harness.behavior.callAgentTool("envoy_report", { message: "Which repo?" }, { threadId: `turn:${envoy.id}` }),
      /ask the user/,
    );
    assert.equal(s.reports.length, 0);
    assert.doesNotMatch(s.helpers.chatInstructions(envoy.id), /Planner/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy's chat reports to its sage only on turns the user did not start", async () => {
  const s = await setup({ chat: true });
  try {
    const envoy = await s.helpers.createTask({
      task: "Fix the search filter",
      projectId: "project-1",
      reportTo: { sageId: "sage-1", name: "Planner" },
    });
    const ask = (threadId: string) =>
      s.harness.behavior.callAgentTool("envoy_report", { message: "Which repo?" }, { threadId });
    s.userTurnIds.add(`turn:${envoy.id}`);
    assert.match(String(await ask(`turn:${envoy.id}`)), /Not sent/);
    s.userTurnIds.clear();
    assert.match(String(await ask(`turn:${envoy.id}`)), /Sent to the sage "Planner"\. Its reply arrives in this chat/);
    assert.equal(s.reports.length, 1);
    assert.match(s.helpers.chatInstructions(envoy.id), /The sage "Planner" started you/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("an Envoy replaces its placeholder name with BB's generated title, renaming its chat too", async () => {
  const regenerated: string[] = [];
  const s = await setup({
    chat: true,
    regenerateTitle: async (threadId) => {
      regenerated.push(threadId);
      return { title: "Fix login crash on startup" };
    },
  });
  try {
    const envoy = (await s.create()) as Envoy;
    assert.equal(envoy.name, "Fix login crash");
    assert.equal(envoy.nameSource, "generated");
    await flushMicrotasks();
    assert.deepEqual(regenerated, [`turn:${envoy.id}`]);
    const updated = s.helpers.get(envoy.id)!;
    assert.equal(updated.name, "Fix login crash on startup");
    assert.equal(updated.nameSource, "generated");
    assert.deepEqual(s.chatLog.renamed, [
      { chatId: `chat-${envoy.id}`, name: "Fix login crash on startup" },
    ]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an explicit name or a rename in flight is never overwritten by title generation", async () => {
  let resolveTitle!: (value: { title: string }) => void;
  const pending = new Promise<{ title: string }>((resolve) => {
    resolveTitle = resolve;
  });
  const regenerated: string[] = [];
  const s = await setup({
    chat: true,
    regenerateTitle: (threadId) => {
      regenerated.push(threadId);
      return pending;
    },
  });
  try {
    const named = (await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      requestId: "explicit-1",
      name: "My explicit title",
    })) as Envoy;
    await flushMicrotasks();
    assert.deepEqual(regenerated, []);
    assert.equal(named.name, "My explicit title");

    const auto = (await s.create()) as Envoy;
    await flushMicrotasks();
    assert.deepEqual(regenerated, [`turn:${auto.id}`]);
    await s.harness.behavior.callRpc("envoys_update", {
      id: auto.id,
      name: "Renamed by user",
    });
    resolveTitle({ title: "Stale generated title" });
    await flushMicrotasks();
    const current = s.helpers.get(auto.id)!;
    assert.equal(current.name, "Renamed by user");
    assert.equal(current.nameSource, "explicit");
    assert.deepEqual(s.chatLog.renamed, [
      { chatId: `chat-${auto.id}`, name: "Renamed by user" },
    ]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("a failing title generator keeps the fallback placeholder without failing creation", async () => {
  const s = await setup({
    chat: true,
    regenerateTitle: async () => {
      throw new Error("AI service unavailable");
    },
  });
  try {
    const envoy = (await s.create()) as Envoy;
    await flushMicrotasks();
    const current = s.helpers.get(envoy.id)!;
    assert.equal(current.creation, "ready");
    assert.equal(current.name, "Fix login crash");
    assert.equal(current.error, null);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("regenerating a chat Envoy's title uses its stored first thread and replaces an explicit name", async () => {
  const regenerated: string[] = [];
  let next = "First generated title";
  const s = await setup({
    chat: true,
    regenerateTitle: async (threadId) => {
      regenerated.push(threadId);
      return { title: next };
    },
  });
  try {
    const envoy = (await s.create()) as Envoy;
    await flushMicrotasks();
    assert.equal(s.helpers.get(envoy.id)!.firstThreadId, `turn:${envoy.id}`);
    await s.harness.behavior.callRpc("envoys_update", { id: envoy.id, name: "Renamed by user" });
    next = "  Regenerated on demand  ";
    const updated = (await s.harness.behavior.callRpc("envoys_regenerate_title", {
      id: envoy.id,
    })) as Envoy;
    assert.deepEqual(regenerated, [`turn:${envoy.id}`, `turn:${envoy.id}`]);
    assert.equal(updated.name, "Regenerated on demand");
    assert.equal(updated.nameSource, "generated");
    assert.deepEqual(s.chatLog.renamed.at(-1), {
      chatId: `chat-${envoy.id}`,
      name: "Regenerated on demand",
    });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("an Envoy from before firstThreadId finds its chat's first thread once and keeps it", async () => {
  const scanned: string[] = [];
  const regenerated: string[] = [];
  const s = await setup({
    chat: true,
    unreportedFirstThread: true,
    firstThread: (chatId) => {
      scanned.push(chatId);
      return "turn-oldest";
    },
    regenerateTitle: async (threadId) => {
      regenerated.push(threadId);
      return { title: "Title from the directive" };
    },
  });
  try {
    const envoy = (await s.create()) as Envoy;
    assert.equal(envoy.firstThreadId, null);
    const cli = await s.helpers.runCli(
      ["regenerate-title", envoy.id.slice(0, 8)],
      {} as any,
    );
    assert.equal(cli.exitCode, 0, cli.stderr);
    assert.equal(cli.stdout, "Title from the directive");
    assert.equal(s.helpers.get(envoy.id)!.firstThreadId, "turn-oldest");
    await s.harness.behavior.callRpc("envoys_regenerate_title", { id: envoy.id });
    assert.deepEqual(scanned, [`chat-${envoy.id}`]);
    assert.deepEqual(regenerated, ["turn-oldest", "turn-oldest"]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("regenerating an older thread Envoy's title uses its own thread", async () => {
  const regenerated: string[] = [];
  const s = await setup({
    regenerateTitle: async (threadId) => {
      regenerated.push(threadId);
      return { title: "Generated from the thread" };
    },
  });
  try {
    const envoy = (await s.harness.behavior.callRpc("envoys_create", {
      ...request,
      name: "Explicit name",
    })) as Envoy;
    await flushMicrotasks();
    assert.deepEqual(regenerated, []);
    const updated = (await s.harness.behavior.callRpc("envoys_regenerate_title", {
      id: envoy.id,
    })) as Envoy;
    assert.deepEqual(regenerated, [envoy.threadId]);
    assert.equal(updated.name, "Generated from the thread");
    assert.equal(updated.nameSource, "generated");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("regenerating fails clearly without a source thread, a title or a matching Envoy", async () => {
  let title: string | null = "Unused";
  const s = await setup({
    chat: true,
    unreportedFirstThread: true,
    regenerateTitle: async () => ({ title }),
  });
  try {
    const envoy = (await s.create()) as Envoy;
    await assert.rejects(
      s.harness.behavior.callRpc("envoys_regenerate_title", { id: envoy.id }),
      /has no thread to generate a title from/,
    );
    await assert.rejects(
      s.harness.behavior.callRpc("envoys_regenerate_title", { id: "missing" }),
      /No Envoy with id missing/,
    );
    const cli = await s.helpers.runCli(["regenerate-title", "zzz"], {} as any);
    assert.equal(cli.exitCode, 1);
    assert.match(cli.stderr!, /No Envoy with id zzz/);
    title = "   ";
    const thread = await setup({ regenerateTitle: async () => ({ title }) });
    try {
      const legacy = (await thread.create()) as Envoy;
      await flushMicrotasks();
      await assert.rejects(
        thread.harness.behavior.callRpc("envoys_regenerate_title", { id: legacy.id }),
        /generated no title/,
      );
      assert.equal(thread.helpers.get(legacy.id)!.name, "Fix login crash");
    } finally {
      await thread.harness.lifecycle.dispose();
    }
    assert.equal(s.helpers.get(envoy.id)!.name, "Fix login crash");
  } finally {
    await s.harness.lifecycle.dispose();
  }
});
