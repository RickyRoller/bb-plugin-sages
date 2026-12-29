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
  "PointerEvent",
  "FocusEvent",
  "KeyboardEvent",
  "DocumentFragment",
  "HTMLInputElement",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: dom.window[name] ?? dom.window.MouseEvent,
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
  dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
  dom.window,
);
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act, fireEvent, waitFor } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { definePluginApp } = await import("@get-bb/plugin-sdk/app");
const { SageHeaderTitle } = await import("./sage-switcher.tsx");
const { SageOptionsMenu } = await import("./sage-options-menu.tsx");

const makeSage = (id, name, extra = {}) => ({
  id,
  name,
  parentId: null,
  envoyId: null,
  archivedAt: null,
  running: false,
  unread: false,
  error: null,
  specialists: [],
  ...extra,
});

const lead = makeSage("sage-1", "Delarune: Finalis", { unread: true });
const aco1 = makeSage("aco-1", "World exploration", { parentId: "sage-1" });
const aco2 = makeSage("aco-2", "Animation pipeline", {
  parentId: "sage-1",
  running: true,
});
const aco3 = makeSage("aco-3", "Combat", {
  parentId: "sage-1",
  error: "turn failed",
});

function render(props) {
  return loadPluginApp(
    definePluginApp((app) => {
      app.slots.experimental_appOverlay({
        id: "sage-switcher-test",
        component: () => React.createElement(SageHeaderTitle, props),
      });
    }),
  ).then((app) => renderSlot(app.appOverlays[0], {}));
}

const popover = () => document.querySelector("[data-sage-switcher]");
const buttonIn = (root, text) =>
  Array.from(root.querySelectorAll("button")).find((each) =>
    each.textContent?.includes(text),
  );

test("acolyte header opens a popover with the lead sage on top and all acolytes below", async () => {
  const slot = await render({
    sage: aco1,
    lead,
    acolytes: [aco1, aco2, aco3],
  });
  try {
    const trigger = slot.container.querySelector("button");
    assert.ok(trigger);
    assert.equal(trigger.textContent.trim(), "World exploration");
    assert.equal(popover(), null);

    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(popover()));

    const buttons = Array.from(popover().querySelectorAll("button"));
    assert.deepEqual(
      buttons.map((each) => each.textContent.trim()),
      [
        "Delarune: Finalis",
        "World exploration",
        "Animation pipeline",
        "Combat",
      ],
    );
    assert.equal(
      buttonIn(popover(), "World exploration").getAttribute("aria-current"),
      "page",
    );
    assert.ok(popover().querySelector('[aria-label="unread"]'));
    assert.ok(popover().querySelector('[aria-label="working"]'));
    assert.ok(popover().querySelector('[aria-label="error"]'));

    // Clicking another acolyte navigates to it and closes the popover.
    await act(async () => {
      fireEvent.click(buttonIn(popover(), "Animation pipeline"));
    });
    assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
      method: "toPluginPanel",
      path: "sages",
      options: { subPath: "aco-2" },
    });
    await waitFor(() => assert.equal(popover(), null));

    // Reopen and jump up to the lead sage.
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(popover()));
    await act(async () => {
      fireEvent.click(buttonIn(popover(), "Delarune: Finalis"));
    });
    assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
      method: "toPluginPanel",
      path: "sages",
      options: { subPath: "sage-1" },
    });
  } finally {
    slot.unmount();
  }
});

test("lead sage with acolytes also opens the switcher; clicking current chat only closes it", async () => {
  const slot = await render({
    sage: lead,
    lead,
    acolytes: [aco1, aco2],
  });
  try {
    const trigger = slot.container.querySelector("button");
    assert.ok(trigger);
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(popover()));
    assert.equal(
      buttonIn(popover(), "Delarune: Finalis").getAttribute("aria-current"),
      "page",
    );

    // Selecting the currently open sage closes without navigating.
    await act(async () => {
      fireEvent.click(buttonIn(popover(), "Delarune: Finalis"));
    });
    assert.equal(slot.inspection.navigateCalls.length, 0);
    await waitFor(() => assert.equal(popover(), null));
  } finally {
    slot.unmount();
  }
});

test("standalone sage without acolytes and Envoy chats render a plain title", async () => {
  const standalone = await render({
    sage: lead,
    lead,
    acolytes: [],
  });
  try {
    assert.equal(standalone.container.querySelector("button"), null);
    assert.equal(standalone.container.textContent.trim(), "Delarune: Finalis");
  } finally {
    standalone.unmount();
  }

  const envoy = await render({
    sage: makeSage("env-sage", "Ship fix", { envoyId: "env-1" }),
    lead,
    acolytes: [aco1],
  });
  try {
    assert.equal(envoy.container.querySelector("button"), null);
    assert.equal(envoy.container.textContent.trim(), "Ship fix");
  } finally {
    envoy.unmount();
  }
});

function renderOptions(props) {
  return loadPluginApp(
    definePluginApp((app) => {
      app.slots.experimental_appOverlay({
        id: "sage-options-test",
        component: () => React.createElement(SageOptionsMenu, props),
      });
    }),
  ).then((app) => renderSlot(app.appOverlays[0], {}));
}

const optionsMenu = () => document.querySelector("[data-sage-options-menu]");

test("SageOptionsMenu collapses lead sage actions into an options popover", async () => {
  const calls = [];
  const slot = await renderOptions({
    sageId: "sage-1",
    isAcolyte: false,
    canClose: false,
    onNewAcolyte: () => calls.push("new"),
    onCloseAcolyte: () => calls.push("close"),
    onEdit: () => calls.push("edit"),
    onDelete: () => calls.push("delete"),
  });
  try {
    const trigger = slot.container.querySelector('button[aria-label="Sage options"]');
    assert.ok(trigger);
    assert.equal(optionsMenu(), null);

    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));

    const labels = Array.from(optionsMenu().querySelectorAll('[role="menuitem"]')).map(
      (each) => each.textContent.trim(),
    );
    assert.deepEqual(labels, ["New acolyte", "Edit", "Delete"]);

    await act(async () => {
      fireEvent.click(buttonIn(optionsMenu(), "New acolyte"));
    });
    assert.deepEqual(calls, ["new"]);
    await waitFor(() => assert.equal(optionsMenu(), null));

    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));
    await act(async () => {
      fireEvent.click(buttonIn(optionsMenu(), "Edit"));
    });
    assert.deepEqual(calls, ["new", "edit"]);
    await waitFor(() => assert.equal(optionsMenu(), null));

    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));
    await act(async () => {
      fireEvent.click(buttonIn(optionsMenu(), "Delete"));
    });
    assert.deepEqual(calls, ["new", "edit", "delete"]);
    await waitFor(() => assert.equal(optionsMenu(), null));
  } finally {
    slot.unmount();
  }
});

test("SageOptionsMenu shows Close acolyte for open acolytes and hides it when closed", async () => {
  const calls = [];
  const openAcolyte = await renderOptions({
    sageId: "aco-1",
    isAcolyte: true,
    canClose: true,
    onNewAcolyte: () => calls.push("new"),
    onCloseAcolyte: () => calls.push("close"),
    onEdit: () => calls.push("edit"),
    onDelete: () => calls.push("delete"),
  });
  try {
    const trigger = openAcolyte.container.querySelector(
      'button[aria-label="Acolyte options"]',
    );
    assert.ok(trigger);
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));
    const labels = Array.from(optionsMenu().querySelectorAll('[role="menuitem"]')).map(
      (each) => each.textContent.trim(),
    );
    assert.deepEqual(labels, ["Close acolyte", "Edit", "Delete"]);

    await act(async () => {
      fireEvent.click(buttonIn(optionsMenu(), "Close acolyte"));
    });
    assert.deepEqual(calls, ["close"]);
    await waitFor(() => assert.equal(optionsMenu(), null));
  } finally {
    openAcolyte.unmount();
  }

  const archivedAcolyte = await renderOptions({
    sageId: "aco-2",
    isAcolyte: true,
    canClose: false,
    onNewAcolyte: () => {},
    onCloseAcolyte: () => {},
    onEdit: () => {},
    onDelete: () => {},
  });
  try {
    const trigger = archivedAcolyte.container.querySelector(
      'button[aria-label="Acolyte options"]',
    );
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));
    const labels = Array.from(optionsMenu().querySelectorAll('[role="menuitem"]')).map(
      (each) => each.textContent.trim(),
    );
    assert.deepEqual(labels, ["Edit", "Delete"]);
  } finally {
    archivedAcolyte.unmount();
  }
});

test("SageOptionsMenu surfaces active watcher status and flag count in the menu", async () => {
  const calls = [];
  const slot = await renderOptions({
    sageId: "sage-watch",
    isAcolyte: false,
    canClose: false,
    watching: true,
    watchFlagsCount: 2,
    onWatch: () => calls.push("watch"),
    onNewAcolyte: () => {},
    onCloseAcolyte: () => {},
    onEdit: () => {},
    onDelete: () => {},
  });
  try {
    const trigger = slot.container.querySelector('button[aria-label="Sage options"]');
    assert.ok(trigger);
    assert.equal(trigger.querySelector("[data-sage-options-watch-dot]"), null);

    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => assert.ok(optionsMenu()));

    const watchItem = buttonIn(optionsMenu(), "Watching");
    assert.ok(watchItem);
    assert.match(watchItem.textContent, /Watching/);
    assert.match(watchItem.textContent, /2/);

    await act(async () => {
      fireEvent.click(watchItem);
    });
    assert.deepEqual(calls, ["watch"]);
    await waitFor(() => assert.equal(optionsMenu(), null));
  } finally {
    slot.unmount();
  }
});
