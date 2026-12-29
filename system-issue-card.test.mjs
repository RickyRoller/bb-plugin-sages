import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { SystemIssueCard } from "./system-issue-card.tsx";
import { formatSystemIssue, parseSystemIssueWorkLine, systemIssueSource } from "./system-issue.ts";

const { window } = new JSDOM("<main></main>");
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

for (const role of ["specialist", "watcher"]) {
  test(`${role} report renders, expands and opens the originating thread`, () => {
    const issue = parseSystemIssueWorkLine(formatSystemIssue({
      kind: "pipeline", summary: "Build stalled", system: role === "watcher" ? role : "CI",
      details: "**Log** " + "x".repeat(500),
    }, {
      role, threadId: "thr_a", specialist: "Builder", title: "Build", provider: "local",
      watchedOwner: { sageName: "Ops", sageId: "abc", isAcolyte: true },
    }));
    const main = document.querySelector("main");
    const root = createRoot(main);
    let target;
    act(() => root.render(h(SystemIssueCard, {
      issue, openThread: id => target = id, Markdown: ({ content }) => h("pre", null, content),
    })));
    assert.match(main.querySelector("article").className, /overflow-wrap:anywhere/);
    assert.equal(main.querySelector("h3").textContent, issue.summary);
    assert.match(main.textContent, role === "watcher" ? /Watcher on specialist "Builder" for acolyte "Ops"/ : /CI.*Specialist "Builder"/);
    assert.doesNotMatch(main.textContent, /From:|thr_a|Log/);
    const [toggle, jump] = main.querySelectorAll("button");
    const card = main.querySelector("article");
    assert.match(card.className, /overflow-hidden rounded-xl/);
    for (const button of [toggle, jump]) assert.match(button.className, /hover:bg-muted/);
    jump.click();
    assert.equal(target, "thr_a");
    act(() => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.match(card.className, /overflow-hidden rounded-xl/);
    assert.equal(main.querySelector("pre").textContent, issue.details);
    assert.match(main.querySelector("pre").parentElement.className, /overflow-x-auto/);
    assert.match(main.textContent, /Providerlocal/);
    if (role === "watcher") assert.match(main.textContent, /Owner IDabc/);
    act(() => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(main.querySelector("pre"), null);
    act(() => root.unmount());
  });
}

test("legacy and unusual source lines preserve evidence", () => {
  const parse = line => parseSystemIssueWorkLine("[system-issue tooling] Slow (thread t)\n" + line);
  assert.equal(parse("log").details, "log");
  assert.deepEqual(systemIssueSource(parse("log")).extra, []);
  assert.deepEqual(systemIssueSource(parse("From: legacy")).extra, ["From: legacy"]);
  assert.deepEqual(systemIssueSource(parse('From: @thread:t · lane "A" of Envoy "B" · system "CI" · custom')), {
    fields: { reporter: 'Lane "A" of Envoy "B"', system: "CI" }, extra: ["custom"],
  });
});

test("issue types have distinct accessible marks and palette-backed colors", () => {
  const main = document.querySelector("main");
  const root = createRoot(main);
  const marks = new Set();
  let fallback;
  for (const [kind, role] of Object.entries({
    inefficiency: "warning",
    friction: "danger",
    architecture: "secondary",
    pipeline: "primary",
    tooling: "info",
    other: null,
    future: null,
    constructor: null,
  })) {
    const issue = parseSystemIssueWorkLine(`[system-issue ${kind}] Slow (thread t)\nlog`);
    act(() => root.render(h(SystemIssueCard, { issue, Markdown: () => null, openThread() {} })));
    const svg = main.querySelector("svg");
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    assert.equal(svg.getAttribute("stroke"), "currentColor");
    if (role) {
      assert.ok(svg.parentElement.style.color.includes(`--sage-${role}`));
    } else {
      assert.equal(svg.parentElement.style.color, "");
    }
    assert.equal(svg.parentElement.textContent.toLowerCase(), kind);
    if (kind === "other") fallback = svg.innerHTML;
    if (fallback) assert.equal(svg.innerHTML, fallback);
    marks.add(svg.innerHTML);
  }
  assert.equal(marks.size, 6);
  const [details, thread] = main.querySelectorAll("button");
  assert.match(details.className, /text-muted-foreground/);
  assert.ok(thread.style.color.includes("--sage-info"));
  for (const button of [details, thread]) assert.match(button.className, /min-h-11/);
  act(() => root.unmount());
});
