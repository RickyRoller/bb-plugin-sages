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

const { waitFor } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { definePluginApp } = await import("@get-bb/plugin-sdk/app");
const {
  SAGES_EXTENSIONS_KEY,
  SageHeaderExtensionSlot,
  registerExtensionSlots,
} = await import("./extensions.tsx");

const app = await loadPluginApp(
  definePluginApp((builder) => {
    registerExtensionSlots(builder);
    builder.slots.navPanel({
      id: "sages",
      title: "Sages",
      icon: "sages/sage",
      path: "sages",
      component: ({ subPath }) =>
        SageHeaderExtensionSlot({
          sageId: subPath,
          sageName: "Build Sage",
          projectId: "proj-1",
          isAcolyte: false,
          isEnvoy: false,
        }),
    });
  }),
);

test("SageHeaderExtensionSlot publishes header anchor, toggles panel, and cleans up on unmount", async () => {
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "sage-1" },
    {
      experimental_panel: {
        toggleTab: () => true,
        openTab: () => true,
        close: () => true,
      },
    },
  );
  const store = globalThis[SAGES_EXTENSIONS_KEY];
  try {
    await waitFor(() => assert.ok(store.getHeader()));
    const header = store.getHeader();
    assert.equal(header.sageId, "sage-1");
    assert.equal(header.sageName, "Build Sage");
    assert.equal(header.projectId, "proj-1");
    assert.equal(header.isAcolyte, false);
    assert.equal(header.isEnvoy, false);
    assert.ok(header.headerElement instanceof dom.window.HTMLElement);

    header.togglePanel({
      id: "sample-ext",
      title: "Sample",
      params: { projectId: "proj-1" },
    });
    assert.deepEqual(slot.inspection.experimental_panelCalls, [
      {
        method: "toggleTab",
        options: {
          tab: {
            id: "extension-panel",
            context: { kind: "nav-panel", panelId: "sages" },
            availability: "action",
          },
          params: { id: "sample-ext", params: { projectId: "proj-1" } },
          title: "Sample",
        },
      },
    ]);
  } finally {
    slot.unmount();
  }
  assert.equal(store.getHeader(), null);
});

test("ExtensionPanelTab publishes panel anchor by extension id and cleans up on unmount", async () => {
  const tabSlot = app.tabs[0];
  assert.ok(tabSlot, "expected generic extension-panel tab to be registered");

  const slot = renderSlot(tabSlot, {
    subPath: "sage-1",
    params: { id: "sample-ext", params: { projectId: "proj-1" } },
  });
  const store = globalThis[SAGES_EXTENSIONS_KEY];
  try {
    await waitFor(() => assert.ok(store.getPanel("sample-ext")));
    const panel = store.getPanel("sample-ext");
    assert.equal(panel.id, "sample-ext");
    assert.deepEqual(panel.params, { projectId: "proj-1" });
    assert.ok(panel.panelElement instanceof dom.window.HTMLElement);
  } finally {
    slot.unmount();
  }
  assert.equal(store.getPanel("sample-ext"), null);
});
