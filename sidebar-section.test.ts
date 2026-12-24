import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { envoySchema, type Envoy } from "./envoy-contract.ts";
import { chatStatus, registerSidebarSection } from "./sidebar-section.ts";

const envoy = (id: string, threadId: string | null, issue = true): Envoy =>
  envoySchema.parse({
    id,
    requestId: `request-${id}`,
    name: id,
    nameSource: "explicit",
    directive: "Fix it",
    projectId: "project-1",
    threadId,
    environmentId: `environment-${id}`,
    lifecycle: "active",
    creation: "ready",
    error: null,
    issue: issue
      ? { key: "APP-1", url: "https://linear.app/acme/issue/APP-1" }
      : null,
    prs: [],
    result: null,
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  });

function setup(
  decorators: Record<string, (input: any) => unknown>,
  hidden: string[] = [],
) {
  const calls: { pluginId: string; input: any }[] = [];
  const order: string[][] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            parentThreadId: threadId === "worker" ? "thread-a" : null,
          }),
      },
      plugins: {
        experimental_discoverRpc: async ({ method }: { method: string }) =>
          Object.keys(decorators).map((pluginId) => ({
            pluginId,
            method,
            displayName: `${pluginId} plugin`,
          })),
        callRpc: async (args: any) => {
          calls.push(args);
          if (args.pluginId === "sidebar-thread-details") return { ok: true };
          return decorators[args.pluginId]!(args.input);
        },
      },
    } as any,
  });
  registerSidebarSection(bb, {
    sages: () => [
      { id: "lead", name: "Web", parentId: null, running: true, unread: true, error: null },
      { id: "open", name: "Search", parentId: "lead", archivedAt: null, running: false, unread: true, error: null },
      { id: "closed", name: "Old", parentId: "lead", archivedAt: "2026-01-01", running: false, unread: true, error: "boom" },
    ],
    chat: () => undefined,
    reorderSages: async (ids) => {
      order.push(ids);
      return ids;
    },
    envoys: () => [envoy("a", "thread-a"), envoy("b", "thread-b", false), envoy("c", null)],
    hiddenBadges: () => hidden,
    activityThrottleMs: 500,
  });
  const get = (threadIds: string[]) =>
    harness.behavior.callRpc("sidebar-section.v1.get", { threadIds }) as Promise<any>;
  return { harness, calls, order, get };
}

test("sections list sages with open acolytes and claim only the asked Envoy threads", async () => {
  const s = setup({});
  const { sections } = await s.get(["thread-a", "unrelated"]);
  const [sages, envoys] = sections;
  assert.deepEqual(
    sages.links.map((l: any) => [l.label, l.children.map((c: any) => c.label)]),
    [["Web", ["Search"]]],
  );
  // A running turn shows over an unread one; a finished one shows until seen.
  assert.equal(sages.links[0].status, "working");
  assert.equal(sages.links[0].children[0].status, "unread");
  assert.deepEqual(envoys.threads.map((t: any) => t.threadId), ["thread-a"]);
  assert.deepEqual(envoys.threads[0].badges[0], {
    label: "[APP-1]",
    tone: "neutral",
    placement: "meta",
    href: "https://linear.app/acme/issue/APP-1",
    title: "https://linear.app/acme/issue/APP-1",
  });
  await s.harness.behavior.callRpc("sidebar-section.v1.reorder", {
    sectionId: "sages",
    ids: ["lead"],
  });
  assert.deepEqual(s.order, [["lead"]]);
});

test("decorator badges follow the issue badge; malformed rows and failing decorators add nothing", async () => {
  const s = setup({
    "dev-servers": ({ envoys }) => ({
      decorations: [
        { envoyId: "a", badges: [{ label: "Server :8099", tone: "success" }] },
        { envoyId: "b", badges: [{ label: "" }] },
        ...envoys.map((e: any) => ({ envoyId: e.id, badges: [{ label: "Simulator", tone: "info" }] })),
      ],
    }),
    broken: () => {
      throw new Error("down");
    },
  });
  const { sections } = await s.get(["thread-a", "thread-b"]);
  const labels = sections[1].threads.map((t: any) => t.badges.map((b: any) => b.label));
  assert.deepEqual(labels, [["[APP-1]", "Server :8099", "Simulator"], ["Simulator"]]);
  const serverCall = s.calls.find((c) => c.pluginId === "dev-servers")!;
  assert.deepEqual(serverCall.input.envoys[0], {
    id: "a",
    threadId: "thread-a",
    projectId: "project-1",
    environmentId: "environment-a",
    lifecycle: "active",
  });
});

test("hidden sources are not asked and the issue badge can be hidden", async () => {
  const s = setup(
    { "dev-servers": () => ({ decorations: [] }) },
    ["issue", "dev-servers"],
  );
  const { sections } = await s.get(["thread-a"]);
  assert.deepEqual(sections[1].threads[0].badges, []);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(
    await s.harness.behavior.callRpc("envoys_badge_sources", null),
    {
      sources: [
        { id: "issue", label: "Issue link" },
        { id: "dev-servers", label: "dev-servers plugin" },
      ],
    },
  );
});

test("Envoy activity publishes at once, then at most once per throttle window", async () => {
  const s = setup({});
  const before = Date.now();
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const emit = (event: "thread.active" | "thread.idle", id: string, parentThreadId: string | null) =>
    s.harness.behavior.emitThreadEvent(event, {
      thread: makeThreadResponse({ id, parentThreadId }),
      lastAssistantText: null,
    } as any);
  const activityAt = async () =>
    (await s.get(["thread-a", "thread-b"])).sections[1].threads.map((t: any) => t.activityAt);
  const refreshes = () =>
    s.calls.filter((c: any) => c.pluginId === "sidebar-thread-details").length;

  // A turn nested under Envoy a publishes right away.
  await emit("thread.active", "deep", "worker");
  await emit("thread.idle", "unrelated", null);
  await wait(20);
  const [a] = await activityAt();
  assert.ok(a >= before);

  // Envoy b's turn inside the window waits for the window to end.
  await emit("thread.idle", "thread-b", null);
  await wait(20);
  assert.deepEqual(await activityAt(), [a, null]);
  await wait(900);
  const [, b] = await activityAt();
  assert.ok(b >= a);
  assert.equal(refreshes(), 2);
});

test("an Envoy with a chat heads its lanes; each lane gets its own workspace badges", async () => {
  const chat = envoySchema.parse({
    ...envoy("d", null),
    environmentId: null,
    chatId: "chat-d",
    lanes: [
      { id: "l1", name: "Web UI", projectId: "project-1", threadId: "lane-1", environmentId: "env-l1", creation: "ready", error: null, createdAt: "2026-10-26T00:00:00Z" },
      { id: "l2", name: "Server API", projectId: "project-2", threadId: "lane-2", environmentId: "env-l2", creation: "ready", error: null, createdAt: "2026-10-26T00:00:00Z" },
      {
        id: "l3", name: "Wallet", projectId: "project-3", threadId: "lane-3", environmentId: "env-l3", creation: "ready", error: null, createdAt: "2026-10-26T00:00:00Z",
        prs: [
          { url: "https://github.com/phantom/wallet-base/pull/46432", owner: "phantom", repo: "wallet-base", number: 46432 },
          { url: "https://github.com/phantom/wallet-base/pull/46433", owner: "phantom", repo: "wallet-base", number: 46433 },
        ],
      },
    ],
  });
  const asked: any[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    sdk: {
      threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }) },
      plugins: {
        experimental_discoverRpc: async ({ method }: { method: string }) =>
          [{ pluginId: "dev-servers", method, displayName: "Dev servers" }],
        callRpc: async (args: any) => {
          if (args.pluginId === "sidebar-thread-details") return { ok: true };
          asked.push(...args.input.envoys);
          return { decorations: [{ envoyId: "d:l1", badges: [{ label: "Server 8081" }] }] };
        },
      },
    } as any,
  });
  registerSidebarSection(bb, {
    sages: () => [],
    chat: (id) =>
      id === "chat-d"
        ? { id, name: "d", parentId: null, running: false, unread: true, error: "The turn failed" }
        : undefined,
    reorderSages: async (ids) => ids,
    envoys: () => [
      envoySchema.parse({
        ...envoy("a", "thread-a"),
        prs: [{ url: "https://github.com/acme/web/pull/7", owner: "acme", repo: "web", number: 7 }],
      }),
      chat,
    ],
    hiddenBadges: () => [],
  });
  const { sections } = (await harness.behavior.callRpc("sidebar-section.v1.get", {
    threadIds: ["thread-a", "lane-1", "lane-3"],
  })) as any;
  const envoys = sections.find((each: any) => each.id === "envoys");
  const sages = sections.find((section: { id: string }) => section.id === "sages");
  assert.deepEqual(sages.actions, [
    { label: "New sage", path: "/plugins/sages/sages", icon: "Plus" },
  ]);
  assert.deepEqual(envoys.actions, [
    { label: "New Envoy", event: "sages:new-envoy", icon: "Plus" },
  ]);
  // The older Envoy is still its thread; the chat Envoy is a group.
  assert.deepEqual(envoys.threads.map((t: any) => t.threadId), ["thread-a"]);
  // Lanes only: an older Envoy's PRs stay off its row.
  assert.deepEqual(envoys.threads[0].detailLinks, []);
  assert.equal(envoys.groups.length, 1);
  const group = envoys.groups[0];
  assert.equal(group.label, "d");
  assert.equal(group.path, "/plugins/sages/sages/chat-d");
  assert.equal(group.kind, "Envoy");
  assert.equal(group.threadKind, "Lane");
  assert.equal(group.icon, null);
  assert.equal(group.status, "error");
  assert.deepEqual(group.badges.map((b: any) => b.label), ["[APP-1]"]);
  // Only lanes in the sidebar are listed, each with its own badges.
  assert.deepEqual(group.threads, [
    { threadId: "lane-1", activityAt: null, badges: [{ label: "Server 8081", tone: "neutral", placement: "meta", href: null, title: null }], detailLinks: [] },
    {
      threadId: "lane-3",
      activityAt: null,
      badges: [],
      // A lane's PRs sit beside its project, each linking to GitHub.
      detailLinks: [
        { label: "#46432", href: "https://github.com/phantom/wallet-base/pull/46432", title: "phantom/wallet-base#46432" },
        { label: "#46433", href: "https://github.com/phantom/wallet-base/pull/46433", title: "phantom/wallet-base#46433" },
      ],
    },
  ]);
  // Decorators see each lane as a workspace of its own.
  assert.deepEqual(asked.map((each) => each.id), ["a", "d:l1", "d:l2", "d:l3"]);
});

test("chatStatus reports working while active specialists are running", () => {
  assert.equal(
    chatStatus({
      id: "sage-1",
      name: "Dev",
      parentId: null,
      running: false,
      hasActiveSpecialists: true,
      unread: false,
      error: null,
    }),
    "working",
  );
  assert.equal(
    chatStatus({
      id: "sage-1",
      name: "Dev",
      parentId: null,
      running: false,
      hasActiveSpecialists: true,
      unread: true,
      error: "earlier failure",
    }),
    "working",
  );
  assert.equal(
    chatStatus({
      id: "sage-1",
      name: "Dev",
      parentId: null,
      running: false,
      hasActiveSpecialists: false,
      unread: true,
      error: null,
    }),
    "unread",
  );
});

test("sages section exposes hideable links, New sage action, and sidebar-section.v1.setHidden", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "sages",
    sdk: { plugins: { experimental_discoverRpc: async () => [] } },
  });
  let hiddenIds: string[] = ["sage-2"];
  registerSidebarSection(bb, {
    sages: () => [
      {
        id: "sage-1",
        name: "Dev Tooling",
        parentId: null,
        hidden: hiddenIds.includes("sage-1"),
        running: false,
        unread: false,
        error: null,
      },
      {
        id: "sage-2",
        name: "Design",
        parentId: null,
        hidden: hiddenIds.includes("sage-2"),
        running: false,
        unread: false,
        error: null,
      },
    ],
    chat: () => undefined,
    reorderSages: async (ids) => ids,
    setHiddenSages: async (ids) => {
      hiddenIds = ids;
      return hiddenIds;
    },
    envoys: () => [],
    hiddenBadges: () => [],
  });

  const before = (await harness.behavior.callRpc("sidebar-section.v1.get", {
    threadIds: [],
  })) as {
    sections: Array<{
      id: string;
      hideable: boolean;
      actions: Array<{ label: string; path: string; icon: string | null }>;
      links: Array<{ id: string; hidden: boolean }>;
    }>;
  };
  const sagesSection = before.sections.find((s) => s.id === "sages")!;
  assert.equal(sagesSection.hideable, true);
  assert.deepEqual(sagesSection.actions, [
    { label: "New sage", path: "/plugins/sages/sages", icon: "Plus" },
  ]);
  assert.deepEqual(
    sagesSection.links.map((l) => [l.id, l.hidden]),
    [
      ["sage-1", false],
      ["sage-2", true],
    ],
  );

  const updated = (await harness.behavior.callRpc(
    "sidebar-section.v1.setHidden",
    {
      sectionId: "sages",
      hiddenIds: ["sage-1"],
    },
  )) as { hiddenIds: string[] };
  assert.deepEqual(updated.hiddenIds, ["sage-1"]);

  await assert.rejects(
    () =>
      harness.behavior.callRpc("sidebar-section.v1.setHidden", {
        sectionId: "envoys",
        hiddenIds: [],
      }),
    /Only sages can be hidden/,
  );
});
