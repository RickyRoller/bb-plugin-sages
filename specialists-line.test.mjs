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
// Radix's popper measures its content.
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
const { SpecialistsLine } = await import("./specialists-line.tsx");

const now = Date.now();
const run = (threadId, name, extra = {}) => ({
  threadId,
  name,
  model: "opus",
  status: "running",
  startedAt: now - 5_000,
  endedAt: null,
  ...extra,
});
const sageOf = (id, name, specialists) => ({ id, name, specialists });
const lead = sageOf("sage-1", "Dev Tooling", [run("thr_own", "bb-tooling")]);
const acolyte = sageOf("aco-1", "Hover polish", [
  run("thr_aco", "reviewer", {
    model: null,
    status: "done",
    startedAt: now - 12_000,
    endedAt: now - 2_000,
  }),
]);

function render(props) {
  return loadPluginApp(
    definePluginApp((app) => {
      app.slots.experimental_appOverlay({
        id: "specialists-line-test",
        component: () => React.createElement(SpecialistsLine, props),
      });
    }),
  ).then((app) => renderSlot(app.appOverlays[0], {}));
}

const card = () => document.querySelector("[data-sage-specialists]");
const buttonIn = (root, text) =>
  Array.from(root.querySelectorAll("button")).find((each) =>
    each.textContent?.includes(text),
  );

test("header shows only the count; the card lists runs by attached chat and navigates", async () => {
  const slot = await render({ sage: lead, acolytes: [acolyte] });
  try {
    const trigger = slot.container.querySelector("button");
    assert.equal(trigger.textContent.trim(), "2 specialists");
    const header = slot.container.textContent;
    assert.doesNotMatch(header, /bb-tooling|reviewer|across|acolyte/);
    assert.equal(card(), null);

    await act(async () => {
      fireEvent.focus(trigger);
    });
    await waitFor(() => assert.ok(card()));
    const text = card().textContent;
    assert.match(text, /Dev Tooling/);
    assert.match(text, /bb-tooling/);
    assert.match(text, /opus · running \d+s/);
    assert.match(text, /Hover polish/);
    assert.match(text, /reviewer/);
    assert.match(text, /default model · took 10s/);
    assert.ok(card().querySelector('[aria-label="running"]'));
    assert.ok(card().querySelector('[aria-label="done"]'));
    // Each run sits under its own chat's header.
    const sections = Array.from(card().querySelectorAll("section"));
    assert.deepEqual(
      sections.map((each) => [
        each.firstElementChild.textContent,
        each.querySelector("li").textContent.includes("reviewer")
          ? "reviewer"
          : "bb-tooling",
      ]),
      [
        ["Dev Tooling", "bb-tooling"],
        ["Hover polish", "reviewer"],
      ],
    );

    fireEvent.click(buttonIn(card(), "reviewer"));
    assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
      method: "toThread",
      threadId: "thr_aco",
    });
    fireEvent.click(buttonIn(card(), "Hover polish"));
    assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
      method: "toPluginPanel",
      path: "sages",
      options: { subPath: "aco-1" },
    });
  } finally {
    slot.unmount();
  }
});

test("one run reads singular; no runs render nothing", async () => {
  const one = await render({ sage: lead, acolytes: [] });
  try {
    const trigger = one.container.querySelector("button");
    assert.equal(trigger.textContent.trim(), "1 specialist");
    await act(async () => {
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    });
    await waitFor(() => assert.match(card()?.textContent ?? "", /bb-tooling/));
    assert.doesNotMatch(card().textContent, /Hover polish/);
  } finally {
    one.unmount();
  }
  const none = await render({
    sage: sageOf("sage-2", "Idle", [
      run("thr_old", "old", { status: "done", endedAt: now - 60_000 }),
    ]),
    acolytes: [],
  });
  try {
    assert.equal(none.container.textContent, "");
  } finally {
    none.unmount();
  }
});
