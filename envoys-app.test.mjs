import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "NodeFilter",
  "MutationObserver",
  "CustomEvent",
  "Event",
  "MouseEvent",
  "DocumentFragment",
  "HTMLInputElement",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: dom.window[name],
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
  dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
  dom.window,
);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, fireEvent, waitFor } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { definePluginApp } = await import("@get-bb/plugin-sdk/app");
const { registerEnvoyApp, openNewEnvoy, EnvoyList } =
  await import("./envoys-app.tsx");
const app = await loadPluginApp(definePluginApp(registerEnvoyApp));
const envoy = {
  id: "envoy-1",
  requestId: "r1",
  name: "Fix crash",
  nameSource: "generated",
  directive: "Fix crash",
  projectId: "project-1",
  threadId: "thread-1",
  environmentId: "environment-1",
  lifecycle: "active",
  creation: "ready",
  error: null,
  issue: { key: "ABC-123", url: "https://tracker.example.com/issue/ABC-123" },
  prs: [],
  chatId: null,
  lanes: [],
  laneId: null,
  result: null,
  createdAt: "2026-10-14",
  updatedAt: "2026-10-14",
};
const sdk = {
  threads: {
    get: async () => ({
      id: "thread-1",
      providerId: "codex",
      environmentId: "environment-1",
    }),
    defaultExecutionOptions: async () => ({
      model: "gpt-6.1-sol",
      reasoningLevel: "low",
      permissionMode: "accept-edits",
    }),
  },
  environments: {
    get: async () => ({
      isWorktree: true,
      branchName: "bb/fix-crash",
      path: "/test/worktrees/fix-crash",
    }),
  },
  projects: {
    get: async () => ({ name: "Example" }),
    branches: async () => ({
      checkout: { kind: "branch" },
      branches: ["main"],
    }),
    list: async () => [
      {
        id: "project-1",
        name: "Example",
        gitRemoteUrl: null,
        sources: [{ hostId: "host-1", isDefault: true }],
      },
    ],
  },
};

test("creation dialog defaults to a worktree, optional name/issue and navigates to stable task thread", async () => {
  let submitted;
  const slot = renderSlot(
    app.appOverlays[0],
    {},
    {
      sdk,
      rpc: {
        envoys_specialists: () => ({ specialists: [], available: true }),
        envoys_create: (input) => {
          submitted = input;
          return envoy;
        },
      },
    },
  );
  try {
    await act(async () => {
      openNewEnvoy("project-1");
    });
    await waitFor(() =>
      assert.ok(
        document.querySelector('[data-testid="bb-new-thread-composer-input"]'),
      ),
    );
    const composer = document.querySelector(
      '[data-testid="bb-new-thread-composer"]',
    );
    assert.equal(
      JSON.parse(composer.dataset.defaultEnvironment).workspace.type,
      "managed-worktree",
    );
    assert.equal(document.querySelector("select"), null);
    const task = document.querySelector(
      '[data-testid="bb-new-thread-composer-input"]',
    );
    fireEvent.change(task, { target: { value: "Fix login crash" } });
    fireEvent.change(
      document.querySelector('input[placeholder^="https://tracker"]'),
      { target: { value: envoy.issue.url } },
    );
    fireEvent.click(
      document.querySelector('[data-testid="bb-new-thread-composer-submit"]'),
    );
    await waitFor(() => assert.ok(submitted));
    assert.equal(submitted.name, "");
    assert.equal(submitted.issueUrl, envoy.issue.url);
    await waitFor(() =>
      assert.ok(
        slot.inspection.navigateCalls.some(
          (call) => call.method === "toThread",
        ),
      ),
    );
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("task list opens the primary thread and renders the issue as a separate link", async () => {
  const slot = renderSlot(
    { component: EnvoyList },
    {},
    { sdk, rpc: { envoys_list: () => ({ envoys: [envoy] }) } },
  );
  try {
    await waitFor(() => assert.ok(slot.queryByText("Fix crash")));
    assert.equal(
      slot.getByText("ABC-123").getAttribute("href"),
      envoy.issue.url,
    );
    fireEvent.click(slot.getByText("Fix crash"));
    assert.ok(
      slot.inspection.navigateCalls.some((call) => call.method === "toThread"),
    );
  } finally {
    slot.lifecycle.unmount();
  }
});

function makeHeaderActionHarness(registration, threadId) {
  const thread = { id: threadId, projectId: "project-1" };
  return function HeaderHarness() {
    const data = registration.useData({
      threadIds: [threadId],
      experimental_threads: [thread],
    });
    const action = registration.item({ thread, data });
    const Overlay = app.appOverlays[0].component;
    const button = action
      ? React.createElement(
          "button",
          {
            type: "button",
            onClick: () => action.run({ requestRename() {} }),
          },
          action.label,
        )
      : null;
    return React.createElement(
      React.Fragment,
      null,
      button,
      React.createElement(Overlay, null),
    );
  };
}
const React = await import("react");

test("chat header exposes task details and attaches a PR without making it ready", async () => {
  let attached;
  const action = app.threadActions.find((entry) => entry.id === "envoy");
  assert.equal(action?.placement, "header");
  const slot = renderSlot(
    { component: makeHeaderActionHarness(action, "thread-1") },
    {},
    {
      sdk,
      rpc: {
        envoys_get: () => envoy,
        envoys_pr: (input) => {
          attached = input;
          return envoy;
        },
      },
    },
  );
  try {
    await waitFor(() => assert.ok(slot.queryByText("Envoy")));
    fireEvent.click(slot.getByText("Envoy"));
    await waitFor(() =>
      assert.ok(slot.queryByText("BB worktree · bb/fix-crash")),
    );
    assert.ok(slot.queryByText("codex · gpt-6.1-sol · low · accept-edits"));
    const input = document.querySelector(
      'input[placeholder^="https://github.com"]',
    );
    fireEvent.change(input, {
      target: { value: "https://github.com/owner/repo/pull/123" },
    });
    fireEvent.click(slot.getByText("Attach PR"));
    await waitFor(() => assert.equal(attached?.action, "attach"));
    assert.equal(attached.id, envoy.id);
    assert.equal(attached.url, "https://github.com/owner/repo/pull/123");
    assert.ok(
      !slot.inspection.rpcCalls.some((call) => call.method.includes("ready")),
    );
  } finally {
    slot.lifecycle.unmount();
  }
});

// SDK 0.6.37's test composer discards onSubmit's promise. Await the
// callback directly here, matching the native composer's rejection contract.
function composerSubmit() {
  const element = document.querySelector(
    '[data-testid="bb-new-thread-composer"]',
  );
  let fiber =
    element[
      Object.keys(element).find((key) => key.startsWith("__reactFiber$"))
    ];
  while (fiber && !fiber.memoizedProps?.onSubmit) fiber = fiber.return;
  assert.ok(fiber?.memoizedProps?.onSubmit);
  return fiber.memoizedProps.onSubmit;
}
test("a rejected launch retains the creation dialog and draft so corrected resubmission uses the same request id", async () => {
  const requests = [];
  const slot = renderSlot(
    app.appOverlays[0],
    {},
    {
      sdk,
      rpc: {
        envoys_specialists: () => ({ specialists: [], available: true }),
        envoys_create: (input) => {
          requests.push(input);
          return requests.length === 1
            ? {
                ...envoy,
                creation: "failed",
                threadId: null,
                error: "Invalid model; correct your selection",
              }
            : envoy;
        },
      },
    },
  );
  try {
    await act(async () => openNewEnvoy("project-1"));
    await waitFor(() =>
      assert.ok(
        document.querySelector('[data-testid="bb-new-thread-composer-input"]'),
      ),
    );
    const task = document.querySelector(
      '[data-testid="bb-new-thread-composer-input"]',
    );
    fireEvent.change(task, { target: { value: "Keep my task directive" } });
    const request = {
      projectId: "project-1",
      environment: { type: "project-default" },
      input: [{ type: "text", text: task.value, mentions: [] }],
    };
    await act(async () =>
      assert.rejects(composerSubmit()(request), /Invalid model/),
    );
    assert.ok(slot.queryByText("Invalid model; correct your selection"));
    assert.ok(document.querySelector('[role="dialog"]'));
    assert.equal(task.value, "Keep my task directive");
    await act(async () => composerSubmit()(request));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].requestId, requests[1].requestId);
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a lane's header is one Envoy button whose dialog opens the Envoy's chat", async () => {
  const chatEnvoy = {
    ...envoy,
    threadId: null,
    chatId: "chat-1",
    laneId: "lane-1",
    lanes: [
      {
        id: "lane-1",
        name: "Theme tokens",
        projectId: "project-1",
        threadId: "thread-1",
        environmentId: "environment-1",
        creation: "ready",
        error: null,
        prs: [],
        createdAt: "2026-10-14",
      },
    ],
  };
  const action = app.threadActions.find((entry) => entry.id === "envoy");
  assert.equal(action?.placement, "header");
  const slot = renderSlot(
    { component: makeHeaderActionHarness(action, "thread-1") },
    {},
    { sdk, rpc: { envoys_get: () => chatEnvoy } },
  );
  try {
    await waitFor(() => assert.ok(slot.queryByText("Envoy")));
    assert.equal(slot.queryByText("Lane"), null);
    fireEvent.click(slot.getByText("Envoy"));
    await waitFor(() => assert.ok(slot.queryByText("Open chat")));
    fireEvent.click(slot.getByText("Open chat"));
    await waitFor(() =>
      assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
        method: "toPluginPanel",
        path: "sages",
        options: { subPath: "chat-1" },
      }),
    );
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a sage page knows when the running turn's agent waits on the user", async () => {
  const React = await import("react");
  const { useAsking } = await import("./app.tsx");
  const Probe = () => React.createElement("p", null, useAsking("thread-9") ? "asking" : "quiet");
  const probeApp = await loadPluginApp(
    definePluginApp((a) => a.slots.experimental_appOverlay({ id: "asking", component: Probe })),
  );
  let pending = [];
  const listeners = [];
  const slot = renderSlot(probeApp.appOverlays[0], {}, {
    sdk: {
      ...sdk,
      subscribe: (args) => {
        listeners.push(args);
        return () => listeners.splice(listeners.indexOf(args), 1);
      },
      threads: {
        ...sdk.threads,
        interactions: {
          list: async ({ threadId }) => (threadId === "thread-9" ? pending : []),
        },
      },
    },
    rpc: {},
  });
  const text = () => document.querySelector("p")?.textContent;
  try {
    await waitFor(() => assert.equal(listeners.length, 1));
    assert.equal(listeners[0].event, "thread:changed");
    assert.equal(listeners[0].threadId, "thread-9");
    await waitFor(() => assert.equal(text(), "quiet"));
    pending = [{ id: "pint-1", threadId: "thread-9", status: "pending" }];
    await act(async () => listeners[0].callback({ entity: "thread", changes: ["title-changed"] }));
    assert.equal(text(), "quiet", "only interaction changes are looked at");
    await act(async () => listeners[0].callback({ entity: "thread", changes: ["interactions-changed"] }));
    await waitFor(() => assert.equal(text(), "asking"));
    pending = [];
    await act(async () => listeners[0].callback({ entity: "thread", changes: ["interactions-changed"] }));
    await waitFor(() => assert.equal(text(), "quiet"));
  } finally {
    slot.unmount();
  }
  assert.equal(listeners.length, 0, "leaving the page stops listening");
});

test("the details dialog regenerates the Envoy's name and shows the new title", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const calls = [];
  const action = app.threadActions.find((entry) => entry.id === "envoy");
  const slot = renderSlot(
    { component: makeHeaderActionHarness(action, "thread-1") },
    {},
    {
      sdk,
      rpc: {
        envoys_get: () => envoy,
        envoys_regenerate_title: async (input) => {
          calls.push(input);
          if (calls.length === 1) throw new Error("No title service");
          await gate;
          return { ...envoy, name: "Fix startup crash on login" };
        },
      },
    },
  );
  try {
    await waitFor(() => assert.ok(slot.queryByText("Envoy")));
    fireEvent.click(slot.getByText("Envoy"));
    await waitFor(() => assert.ok(slot.queryByText("Regenerate")));
    fireEvent.click(slot.getByText("Regenerate"));
    await waitFor(() => assert.ok(slot.queryByText("No title service")));
    fireEvent.click(slot.getByText("Regenerate"));
    await waitFor(() => assert.ok(slot.queryByText("Regenerating…")));
    assert.equal(slot.getByText("Regenerating…").closest("button").disabled, true);
    assert.equal(slot.queryByText("No title service"), null);
    await act(async () => release());
    await waitFor(() => assert.ok(slot.queryByText("Regenerate")));
    assert.deepEqual(calls, [{ id: envoy.id }, { id: envoy.id }]);
    assert.ok(
      [...document.querySelectorAll("input")].some(
        (input) => input.value === "Fix startup crash on login",
      ),
    );
    assert.ok(slot.queryByRole("heading", { name: "Fix startup crash on login" }));
  } finally {
    slot.lifecycle.unmount();
  }
});

test("marking an Envoy completed closes the details dialog only on success", async () => {
  const calls = [];
  const action = app.threadActions.find((entry) => entry.id === "envoy");
  const slot = renderSlot(
    { component: makeHeaderActionHarness(action, "thread-1") },
    {},
    {
      sdk,
      rpc: {
        envoys_get: () => envoy,
        envoys_lifecycle: async (input) => {
          calls.push(input);
          if (calls.length === 1) throw new Error("Archive failed");
          return { ...envoy, lifecycle: input.lifecycle };
        },
      },
    },
  );
  try {
    await waitFor(() => assert.ok(slot.queryByText("Envoy")));
    fireEvent.click(slot.getByText("Envoy"));
    await waitFor(() => assert.ok(slot.queryByText("Mark completed")));
    await act(async () => {
      fireEvent.click(slot.getByText("Mark completed"));
    });
    assert.ok(slot.queryByText("Archive failed"));
    assert.ok(slot.queryByText("Mark completed"), "error keeps dialog open");
    await act(async () => {
      fireEvent.click(slot.getByText("Mark completed"));
    });
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.deepEqual(calls, [
      { id: envoy.id, lifecycle: "completed" },
      { id: envoy.id, lifecycle: "completed" },
    ]);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("BoundedComposerBox caps composer height and tracks chrome height via ResizeObserver", async () => {
  const React = await import("react");
  const { BoundedComposerBox } = await import("./app.tsx");
  const observers = [];
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  };
  const Probe = () =>
    React.createElement(
      BoundedComposerBox,
      null,
      React.createElement("div", { "data-promptbox-editor-scroll": "" }),
    );
  const probeApp = await loadPluginApp(
    definePluginApp((a) =>
      a.slots.experimental_appOverlay({ id: "composer-cap", component: Probe }),
    ),
  );
  const slot = renderSlot(probeApp.appOverlays[0], {}, { sdk, rpc: {} });
  try {
    const box = document.querySelector("[data-sages-composer-box]");
    const scroll = document.querySelector("[data-promptbox-editor-scroll]");
    assert.ok(box, "renders composer wrapper");
    assert.ok(scroll, "renders inner scroll container");
    assert.match(
      box.className,
      /\[--sages-composer-max-height:calc\(var\(--bb-shell-height,100dvh\)_\*_0\.5\)\]/,
    );
    assert.match(
      box.className,
      /md:\[--sages-composer-max-height:min\(600px,calc\(var\(--bb-shell-height,100dvh\)_\*_0\.65\)\)\]/,
    );
    assert.match(
      box.className,
      /\[--composer-editor-available-height:max\(80px,calc\(var\(--sages-composer-max-height\)_-_var\(--sages-composer-chrome,7rem\)\)\)\]/,
    );
    // In jsdom offsetHeight is 0, so it must not overwrite the CSS fallback with 0px.
    assert.equal(box.style.getPropertyValue("--sages-composer-chrome"), "");

    let boxHeight = 192;
    let scrollHeight = 80;
    Object.defineProperty(box, "offsetHeight", {
      configurable: true,
      get: () => boxHeight,
    });
    Object.defineProperty(scroll, "offsetHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    assert.equal(observers.length, 1);
    observers[0].cb();
    assert.equal(
      box.style.getPropertyValue("--sages-composer-chrome"),
      "112px",
    );

    // Adding an attachment strip increases boxHeight without changing scrollHeight.
    boxHeight = 264;
    observers[0].cb();
    assert.equal(
      box.style.getPropertyValue("--sages-composer-chrome"),
      "184px",
    );
  } finally {
    slot.unmount();
    globalThis.ResizeObserver = originalResizeObserver;
  }
  assert.equal(observers[0]?.disconnected, true);
});

test("ErrorLine supports Retry and Dismiss actions", async () => {
  const React = await import("react");
  const { ErrorLine } = await import("./app.tsx");
  let retried = 0;
  let dismissed = 0;
  function Probe() {
    return React.createElement(ErrorLine, {
      error: "Failed to fetch",
      onRetry: () => {
        retried += 1;
      },
      onDismiss: () => {
        dismissed += 1;
      },
    });
  }
  const probeApp = await loadPluginApp(
    definePluginApp((a) =>
      a.slots.experimental_appOverlay({ id: "error-line", component: Probe }),
    ),
  );
  const slot = renderSlot(probeApp.appOverlays[0], {}, { sdk, rpc: {} });
  try {
    const alert = slot.getByRole("alert");
    assert.match(alert.textContent ?? "", /Failed to fetch/);
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    fireEvent.click(slot.getByRole("button", { name: "Dismiss error" }));
    assert.equal(retried, 1);
    assert.equal(dismissed, 1);
  } finally {
    slot.unmount();
  }
});
