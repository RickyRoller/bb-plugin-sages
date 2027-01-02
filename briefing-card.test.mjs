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
  "KeyboardEvent",
  "MouseEvent",
  "HTMLImageElement",
  "HTMLVideoElement",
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

const React = await import("react");
const { fireEvent } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { definePluginApp } = await import("@get-bb/plugin-sdk/app");
const { BriefingCard, inferLinkKind } = await import("./briefing-card.tsx");
const {
  INITIAL_ZOOM_VIEW,
  clampScale,
  constrainView,
  zoomAroundPoint,
} = await import("./briefing-lightbox.tsx");
const { foldTranscript, selectRolledMessageIds } =
  await import("./briefing-contract.ts");

const sampleBriefing = {
  id: "bf_12345678",
  sageId: "sage-1",
  anchorI: 1,
  updatedI: 4,
  updateCount: 3,
  rolledMessageIds: [1, 2, 3],
  data: {
    title: "Trade notes rollout",
    status: "needs_input",
    summary: "Two lanes done, one blocked on copy review.",
    needsYou: [
      "Approve toast copy for empty note state?",
      "Ship backend PR before mobile?",
    ],
    items: [
      {
        name: "wallet",
        status: "done",
        summary: "UI + tests green",
        threadId: "thr_wallet1",
        url: "https://github.com/phantom/wallet/pull/41800",
        links: [],
      },
      {
        name: "backend",
        status: "blocked",
        summary: "Waiting on rollout flag decision",
        threadId: "thr_backend1",
        links: [
          { label: "briefings.ts", path: "/Users/ricky/Development/personal/bb-plugin-sages/briefings.ts" },
          {
            label: "/Users/ricky/Development/personal/bb-plugin-sages/server.ts",
            path: "/Users/ricky/Development/personal/bb-plugin-sages/server.ts",
          },
        ],
      },
    ],
    checks: [
      { name: "typecheck", status: "pass", detail: "tsc --noEmit exited 0" },
      { name: "tests", status: "pass", detail: "68/68 passed" },
      { name: "live UI", status: "skipped", detail: "Awaiting user OK to reload" },
    ],
    media: [
      {
        id: "0123456789abcdef.png",
        kind: "image",
        mimeType: "image/png",
        filename: "wallet-home.png",
        caption: "Wallet home after login",
      },
      {
        id: "fedcba9876543210.mp4",
        kind: "video",
        mimeType: "video/mp4",
        filename: "note-transition.mp4",
        caption: "Add note transition",
      },
    ],
  },
  createdAt: "2026-12-04T10:00:00.000Z",
  updatedAt: "2026-12-04T10:15:00.000Z",
};

const sampleRolled = [
  {
    i: 1,
    kind: "work",
    text: "[lane wallet] report (thread thr_wallet1): done",
    date: "2026-12-04T10:01:00.000Z",
  },
  {
    i: 2,
    kind: "sage",
    text: "Wallet lane done, waiting on backend.",
    date: "2026-12-04T10:01:05.000Z",
  },
  {
    i: 3,
    kind: "work",
    text: "[lane backend] report (thread thr_backend1): needs decision",
    date: "2026-12-04T10:10:00.000Z",
  },
];

function makeTestApp(props) {
  return loadPluginApp(
    definePluginApp((app) => {
      app.slots.experimental_appOverlay({
        id: "briefing-test",
        component: () => React.createElement(BriefingCard, props),
      });
    }),
  );
}

test("BriefingCard renders sections, toggles details/history, and navigates threads", async () => {
  const app = await makeTestApp({
    briefing: sampleBriefing,
    rolledMessages: sampleRolled,
    threadLabels: new Map([["thr_wallet1", "Wallet lane"]]),
    renderInline: (text) => React.createElement("span", null, text),
    renderRolledMessage: (msg) =>
      React.createElement("div", { "data-rolled-i": msg.i }, msg.text),
  });

  const slot = renderSlot(app.appOverlays[0], {});

  try {
    const text = slot.container.textContent ?? "";
    assert.match(text, /Trade notes rollout/);
    assert.match(text, /Needs input/);
    assert.match(text, /1\/2 \(50%\)/);
    assert.match(text, /Approve toast copy for empty note state\?/);
    assert.match(text, /PR #41800/);
    assert.match(text, /Updated from 2 reports/);
    // Workstreams show a status dot without redundant text for normal states,
    // while exception states (blocked/failed) still surface a text label.
    const workstreamRows = Array.from(slot.container.querySelectorAll("ul > li"));
    assert.equal(workstreamRows.length, 2);
    assert.ok(workstreamRows[0].querySelector('span[aria-label="done"]'));
    assert.equal(
      Array.from(workstreamRows[0].querySelectorAll("span")).some(
        (el) => el.textContent === "done",
      ),
      false,
    );
    assert.ok(workstreamRows[1].querySelector('span[aria-label="blocked"]'));
    assert.equal(
      Array.from(workstreamRows[1].querySelectorAll("span")).some(
        (el) => el.textContent === "blocked",
      ),
      true,
    );
    const pathChips = Array.from(slot.container.querySelectorAll("code[title]"));
    assert.deepEqual(
      pathChips.map((el) => [el.textContent, el.getAttribute("title")]),
      [
        ["briefings.ts", "/Users/ricky/Development/personal/bb-plugin-sages/briefings.ts"],
        ["server.ts", "/Users/ricky/Development/personal/bb-plugin-sages/server.ts"],
      ],
    );

    // Details stay collapsed until the toggle is clicked.
    assert.doesNotMatch(text, /tsc --noEmit exited 0/);
    const detailsButton = Array.from(slot.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Details"),
    );
    assert.ok(detailsButton, "Details toggle button should exist");
    fireEvent.click(detailsButton);
    assert.match(slot.container.textContent ?? "", /tsc --noEmit exited 0/);

    // Rolled history is collapsed by default and expands on click.
    assert.equal(slot.container.querySelector("[data-rolled-i]"), null);
    const historyButton = Array.from(slot.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Show history (3)"),
    );
    assert.ok(historyButton, "Show history button should exist");
    fireEvent.click(historyButton);
    assert.equal(slot.container.querySelectorAll("[data-rolled-i]").length, 3);

    // Thread link chip uses resolved label and navigates on click.
    const threadButton = Array.from(slot.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Wallet lane"),
    );
    assert.ok(threadButton, "Wallet lane button should exist");
    fireEvent.click(threadButton);
    assert.deepEqual(slot.inspection.navigateCalls.at(-1), {
      method: "toThread",
      threadId: "thr_wallet1",
    });

    // Media thumbnails render with plugin HTTP URLs and open the lightbox on click.
    assert.match(slot.container.textContent ?? "", /Media \(2\)/);
    const thumbImg = slot.container.querySelector('img[alt="Wallet home after login"]');
    assert.ok(thumbImg, "Image thumbnail should render");
    assert.equal(
      thumbImg.getAttribute("src"),
      "/api/v1/plugins/test-plugin/http/briefing-media?sageId=sage-1&id=0123456789abcdef.png",
    );
    const thumbVideo = slot.container.querySelector("video");
    assert.ok(thumbVideo, "Video thumbnail should render");
    assert.equal(
      thumbVideo.getAttribute("src"),
      "/api/v1/plugins/test-plugin/http/briefing-media?sageId=sage-1&id=fedcba9876543210.mp4",
    );
    const openShotBtn = slot.container.querySelector(
      'button[aria-label="Open image: Wallet home after login"]',
    );
    assert.ok(openShotBtn, "Image thumbnail button should exist");
    fireEvent.click(openShotBtn);
    const lightbox = document.querySelector('[data-briefing-lightbox="true"]');
    assert.ok(lightbox, "Clicking thumbnail should open lightbox dialog");
    assert.ok(
      lightbox.hasAttribute("data-bb-portaled-overlay") &&
        lightbox.hasAttribute("data-bb-plugin-root"),
      "Portaled lightbox must include BB plugin CSS scope attributes",
    );
    const lightboxImg = lightbox.querySelector(
      'img[alt="Wallet home after login"]',
    );
    assert.ok(lightboxImg, "Lightbox should render the active image");

    const zoomLevel = () =>
      lightbox
        .querySelector("[data-lightbox-zoom-level]")
        ?.getAttribute("data-lightbox-zoom-level");
    assert.equal(zoomLevel(), "100");

    // Single-clicking the image zooms in (matching cursor-zoom-in) and keeps the lightbox open.
    fireEvent.click(lightboxImg);
    assert.ok(
      document.querySelector('[data-briefing-lightbox="true"]'),
      "Single-clicking the image should keep the lightbox open",
    );
    assert.equal(zoomLevel(), "250");
    assert.match(lightboxImg.style.transform, /scale\(2\.5\)/u);

    // Clicking the Reset zoom button returns to 100%.
    const resetBtn = lightbox.querySelector('button[aria-label="Reset zoom"]');
    assert.ok(resetBtn, "Reset zoom button should appear when zoomed");
    fireEvent.click(resetBtn);
    assert.equal(zoomLevel(), "100");

    // Zoom controls (+, -) work on images.
    const zoomInBtn = lightbox.querySelector('button[aria-label="Zoom in"]');
    assert.ok(zoomInBtn, "Zoom in button should exist");
    fireEvent.click(zoomInBtn);
    assert.equal(zoomLevel(), "150");
    assert.match(lightboxImg.style.transform, /scale\(1\.5\)/u);

    const zoomOutBtn = lightbox.querySelector('button[aria-label="Zoom out"]');
    assert.ok(zoomOutBtn, "Zoom out button should exist");
    fireEvent.click(zoomOutBtn);
    assert.equal(zoomLevel(), "100");

    // Double-clicking toggles zoom (100% -> 250% -> 100%).
    fireEvent.doubleClick(lightboxImg);
    assert.equal(zoomLevel(), "250");
    fireEvent.doubleClick(lightboxImg);
    assert.equal(zoomLevel(), "100");

    // Keyboard shortcuts (+, 0) zoom and reset.
    fireEvent.keyDown(window, { key: "+" });
    assert.equal(zoomLevel(), "150");
    fireEvent.keyDown(window, { key: "0" });
    assert.equal(zoomLevel(), "100");

    // Escape closes the lightbox.
    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(
      document.querySelector('[data-briefing-lightbox="true"]'),
      null,
      "Escape should close the lightbox",
    );
  } finally {
    slot.unmount();
  }
});

test("BriefingCard omits optional sections cleanly for a minimal single-turn report", async () => {
  const minimal = {
    id: "bf_minimal1",
    sageId: "sage-1",
    anchorI: 5,
    updatedI: 5,
    updateCount: 1,
    rolledMessageIds: [],
    data: {
      title: "Quick fix applied",
      status: "ready",
      summary: "Fixed null check in parser",
      needsYou: [],
      items: [],
      checks: [{ name: "tests", status: "pass" }],
      media: [],
    },
    createdAt: "2026-12-04T11:00:00.000Z",
    updatedAt: "2026-12-04T11:00:00.000Z",
  };
  const app = await makeTestApp({
    briefing: minimal,
    rolledMessages: [],
    renderInline: (text) => React.createElement("span", null, text),
    renderRolledMessage: (msg) => React.createElement("div", null, msg.text),
  });

  const slot = renderSlot(app.appOverlays[0], {});
  try {
    const text = slot.container.textContent ?? "";
    assert.match(text, /Quick fix applied/);
    assert.match(text, /Fixed null check in parser/);
    assert.equal(slot.container.querySelector('[role="progressbar"]'), null);
    assert.doesNotMatch(text, /Needs you/);
    assert.doesNotMatch(text, /Workstreams/);
    assert.doesNotMatch(text, /Show history/);
    assert.doesNotMatch(text, /Details/);
    assert.doesNotMatch(text, /Media \(/);
  } finally {
    slot.unmount();
  }
});

test("BriefingCard renders link-type icons for videos, images, PRs, docs, code, and threads", async () => {
  assert.equal(
    inferLinkKind({ label: "Playblast", url: "https://example.com/clip.mp4?v=1" }),
    "video",
  );
  assert.equal(
    inferLinkKind({ label: "Demo", url: "https://youtu.be/abc123" }),
    "video",
  );
  assert.equal(
    inferLinkKind({ label: "Shot", path: "/tmp/render/keyframe_start.png" }),
    "image",
  );
  assert.equal(
    inferLinkKind({ label: "SFX", url: "https://example.com/hit.wav" }),
    "audio",
  );
  assert.equal(
    inferLinkKind({ label: "PR #12", url: "https://github.com/org/repo/pull/12" }),
    "pr",
  );
  assert.equal(
    inferLinkKind({ label: "Notes", path: "/repo/README.md" }),
    "doc",
  );
  assert.equal(
    inferLinkKind({ label: "server.ts", path: "/repo/server.ts" }),
    "code",
  );
  assert.equal(
    inferLinkKind({ label: "Renders", path: "/repo/Renders/" }),
    "folder",
  );
  assert.equal(
    inferLinkKind({ label: "Thread", threadId: "thr_abc" }),
    "thread",
  );
  assert.equal(
    inferLinkKind({ label: "Site", url: "https://example.com/status" }),
    "external",
  );

  const mediaLinksBriefing = {
    ...sampleBriefing,
    data: {
      ...sampleBriefing.data,
      items: [
        {
          name: "Stage 1 · Unsheathe",
          status: "done",
          summary: "Merged to main.",
          threadId: "thr_anim1",
          links: [
            {
              label: "Iso Playblast",
              url: "https://suzamaki--8769.getbb.app/anim/iso.mp4",
            },
            {
              label: "PR #42",
              url: "https://github.com/org/repo/pull/42",
            },
            {
              label: "Keyframe",
              path: "/repo/keyframe.png",
            },
            {
              label: "README",
              path: "/repo/README.md",
            },
            {
              label: "server.ts",
              path: "/repo/server.ts",
            },
          ],
        },
      ],
    },
  };

  const app = await makeTestApp({
    briefing: mediaLinksBriefing,
    rolledMessages: [],
    renderInline: (text) => React.createElement("span", null, text),
    renderRolledMessage: (msg) => React.createElement("div", null, msg.text),
  });
  const slot = renderSlot(app.appOverlays[0], {});
  try {
    const videoLink = slot.container.querySelector('[data-link-kind="video"]');
    assert.ok(videoLink, "video link should have data-link-kind=video");
    assert.ok(videoLink.querySelector('svg[data-link-icon="video"]'));

    const prLink = slot.container.querySelector('[data-link-kind="pr"]');
    assert.ok(prLink, "PR link should have data-link-kind=pr");
    assert.ok(prLink.querySelector('[data-icon="GitPullRequest"]'));

    const threadLink = slot.container.querySelector('[data-link-kind="thread"]');
    assert.ok(threadLink, "thread link should have data-link-kind=thread");
    assert.ok(threadLink.querySelector('[data-icon="MessageSquare"]'));

    const imageLink = slot.container.querySelector('[data-link-kind="image"]');
    assert.ok(imageLink, "image path should have data-link-kind=image");
    assert.ok(imageLink.querySelector('svg[data-link-icon="image"]'));

    const docLink = slot.container.querySelector('[data-link-kind="doc"]');
    assert.ok(docLink, "doc path should have data-link-kind=doc");
    assert.ok(docLink.querySelector('[data-icon="FileText"]'));

    const codeLink = slot.container.querySelector('[data-link-kind="code"]');
    assert.ok(codeLink, "code path should have data-link-kind=code");
    assert.ok(codeLink.querySelector('[data-icon="Code"]'));
  } finally {
    slot.unmount();
  }
});

test("selectRolledMessageIds never rolls sage replies from user conversations", () => {
  // Mirrors the Combat acolyte scenario: user kicks off work, chats back and
  // forth while the specialist runs, then the specialist reports back and
  // updates the existing briefing in place.
  const messages = [
    { i: 304, kind: "user" },
    { i: 326, kind: "sage" }, // reply to 304 (initial briefing + handoff)
    { i: 327, kind: "user" },
    { i: 331, kind: "sage" }, // reply to 327
    { i: 332, kind: "user" },
    { i: 341, kind: "sage" }, // reply to 332
    { i: 342, kind: "work" }, // specialist finished
    { i: 352, kind: "sage" }, // current turn reply
  ];

  const rolled = selectRolledMessageIds({
    existingRolled: [],
    messages,
    currentTurnBoundary: 342,
    maxRolled: 60,
  });

  // Only the unattended specialist work report is rolled; all user-turn sage
  // replies (326, 331, 341) and the current turn reply (352) stay visible.
  assert.deepEqual(rolled, [342]);

  // If a second unattended work update arrives with no user message in between,
  // the prior unattended sage reply (352) IS rolled alongside both work reports.
  const afterSecondWork = selectRolledMessageIds({
    existingRolled: rolled,
    messages: [
      ...messages,
      { i: 355, kind: "work" },
      { i: 358, kind: "sage" },
    ],
    currentTurnBoundary: 355,
    maxRolled: 60,
  });
  assert.deepEqual(afterSecondWork, [342, 352, 355]);
});

test("foldTranscript keeps direct sage replies to user messages visible even for legacy rolledMessageIds", () => {
  const mk = (i, kind, text) => ({
    i,
    kind,
    text,
    date: "2026-12-31T07:00:00.000Z",
  });
  const messages = [
    mk(304, "user", "Kick off baseline reset"),
    mk(326, "sage", "Kicked off game-developer; let's talk mechanics while it runs."),
    mk(327, "user", "Here are my resource ideas"),
    mk(331, "sage", "Great order to build this..."),
    mk(332, "user", "Sold on per-weapon resources"),
    mk(341, "sage", "Locked in on all three points."),
    mk(342, "work", "[game-developer] report: done"),
    mk(352, "sage", "Verified game-developer; ready to merge."),
  ];
  const legacyBriefing = {
    ...sampleBriefing,
    id: "bf_legacy",
    anchorI: 304,
    updatedI: 352,
    rolledMessageIds: [326, 331, 341, 342],
    rolledMessages: [messages[1], messages[3], messages[5], messages[6]],
  };

  const entries = foldTranscript(messages, [legacyBriefing]);
  const visibleMessageIds = entries
    .filter((entry) => entry.kind === "message")
    .map((entry) => entry.message.i);
  assert.deepEqual(visibleMessageIds, [304, 326, 327, 331, 332, 341, 352]);

  const briefingEntry = entries.find((entry) => entry.kind === "briefing");
  assert.ok(briefingEntry);
  assert.deepEqual(
    briefingEntry.rolledMessages.map((msg) => msg.i),
    [342],
  );
});

test("briefing lightbox zoom math clamps scale, preserves focal point, and constrains pan bounds", () => {
  assert.equal(clampScale(0.2), 1);
  assert.equal(clampScale(20), 8);
  assert.equal(clampScale(Number.NaN), 1);

  const zoomed = zoomAroundPoint(INITIAL_ZOOM_VIEW, 2, { x: 100, y: -50 });
  assert.equal(zoomed.scale, 2);
  assert.deepEqual(zoomed.offset, { x: -100, y: 50 });

  // Panning beyond the scaled image overhang is clamped to the viewport edge.
  const clamped = constrainView(
    { scale: 2, offset: { x: 999, y: -999 } },
    { width: 600, height: 400 },
    { width: 800, height: 600 },
  );
  // maxX = (600*2 - 800)/2 = 200, maxY = (400*2 - 600)/2 = 100
  assert.deepEqual(clamped, { scale: 2, offset: { x: 200, y: -100 } });

  // Zooming back to 1x resets offset to origin.
  assert.deepEqual(
    zoomAroundPoint(zoomed, 1, { x: 100, y: -50 }),
    INITIAL_ZOOM_VIEW,
  );
});
