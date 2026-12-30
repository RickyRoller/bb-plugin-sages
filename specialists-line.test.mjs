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
const { SpecialistsLine, formatRunTaskTitle } = await import(
  "./specialists-line.tsx"
);

const now = Date.now();
const run = (threadId, name, extra = {}) => ({
  threadId,
  name,
  model: "opus",
  title: null,
  status: "running",
  startedAt: now - 5_000,
  endedAt: null,
  ...extra,
});
const sageOf = (id, name, specialists) => ({ id, name, specialists });
const lead = sageOf("sage-1", "Dev Tooling", [
  run("thr_own", "bb-tooling", {
    title: "bb-tooling: Audit build cache invalidation",
  }),
]);
const acolyte = sageOf("aco-1", "Hover polish", [
  run("thr_aco", "reviewer", {
    model: null,
    title: "reviewer - Check specialist popover hierarchy",
    status: "done",
    startedAt: now - 12_000,
    endedAt: now - 2_000,
  }),
]);

function render(props, options = {}) {
  return loadPluginApp(
    definePluginApp((app) => {
      app.slots.experimental_appOverlay({
        id: "specialists-line-test",
        component: () => React.createElement(SpecialistsLine, props),
      });
    }),
  ).then((app) => renderSlot(app.appOverlays[0], {}, options));
}

const card = () => document.querySelector("[data-sage-specialists]");
const buttonIn = (root, text) =>
  Array.from(root.querySelectorAll("button")).find((each) =>
    each.textContent?.includes(text),
  );

test("formatRunTaskTitle strips redundant leading specialist prefix", () => {
  assert.equal(
    formatRunTaskTitle("game-developer", "game-developer: Audit GAS cooldowns"),
    "Audit GAS cooldowns",
  );
  assert.equal(
    formatRunTaskTitle("reviewer", "Reviewer - Check auth refresh flow"),
    "Check auth refresh flow",
  );
  assert.equal(
    formatRunTaskTitle("engineer", "Fix background task wakeup race"),
    "Fix background task wakeup race",
  );
  assert.equal(formatRunTaskTitle("engineer", "   "), null);
});

test("header shows only the count; the card lists runs with titles, omits 'running' text, applies palette colors, and navigates", async () => {
  const slot = await render({
    sage: lead,
    acolytes: [acolyte],
    palette: {
      primary: "#349383",
      secondary: "#7783df",
    },
  });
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
    assert.match(text, /Audit build cache invalidation/);
    assert.doesNotMatch(text, /\brunning\b/);
    assert.doesNotMatch(text, /\btook\b/);
    assert.match(text, /opus/);
    assert.match(text, /Hover polish/);
    assert.match(text, /reviewer/);
    assert.match(text, /Check specialist popover hierarchy/);
    assert.match(text, /default model/);
    assert.match(text, /10s/);
    assert.ok(card().querySelector('[aria-label="running"]'));
    assert.ok(card().querySelector('[aria-label="done"]'));

    // Palette colors are applied to section header and specialist name.
    await waitFor(() => {
      const firstHeader = card().querySelector("section > div");
      assert.equal(firstHeader.style.color, "rgb(52, 147, 131)");
    });
    const specialistName = card().querySelector("section li button span span span:last-child");
    assert.equal(specialistName.style.color, "rgb(119, 131, 223)");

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

test("opening the popover refreshes thread titles via sdk.threads.get", async () => {
  const freshSage = sageOf("sage-3", "Systems Audits", [
    run("thr_live", "game-developer", {
      model: "codex/gpt-6.3-astra (persistent)",
      title: null,
    }),
  ]);
  const slot = await render(
    { sage: freshSage, acolytes: [] },
    {
      sdk: {
        threads: {
          get: async ({ threadId }) => ({
            id: threadId,
            title: "game-developer: Audit UE5 GAS ability cooldowns",
          }),
        },
      },
    },
  );
  try {
    const trigger = slot.container.querySelector("button");
    await act(async () => {
      fireEvent.focus(trigger);
    });
    await waitFor(() =>
      assert.match(card()?.textContent ?? "", /Audit UE5 GAS ability cooldowns/),
    );
    assert.doesNotMatch(card().textContent, /game-developer: Audit/);
  } finally {
    slot.unmount();
  }
});

test("chained specialist run displays step progress and upcoming specialists", async () => {
  const chainedSage = sageOf("sage-4", "Art Pipeline", [
    run("thr_chain_1", "lumiel", {
      title: "lumiel: Generate hero concept",
      chain: {
        step: 1,
        total: 3,
        remaining: ["art-director", "reviewer"],
      },
    }),
  ]);
  const slot = await render({ sage: chainedSage, acolytes: [] });
  try {
    const trigger = slot.container.querySelector("button");
    await act(async () => {
      fireEvent.focus(trigger);
    });
    await waitFor(() => assert.ok(card()));
    const chainEl = card().querySelector("[data-specialist-chain]");
    assert.ok(chainEl);
    assert.equal(
      chainEl.textContent,
      "step 1/3 · next: art-director → reviewer",
    );
  } finally {
    slot.unmount();
  }
});
