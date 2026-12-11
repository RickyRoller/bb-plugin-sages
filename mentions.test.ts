import assert from "node:assert/strict";
import { test } from "node:test";
import {
  envoyMentionContext,
  envoyMentionItems,
  mentionContext,
  mentionItems,
  type MentionableEnvoy,
  type MentionableSage,
} from "./mentions.ts";

const sage = (id: string, name: string, parentId: string | null = null, extra: Partial<MentionableSage> = {}) =>
  ({ id, name, topic: "", parentId, archivedAt: null, ...extra }) as MentionableSage;
const sages = [
  sage("web", "Web", null, { topic: "Web app" }),
  sage("search", "Search", "web", { topic: "Search page" }),
  sage("old", "Old acolyte", "web", { archivedAt: "2026-01-01" }),
  sage("infra", "Infra"),
  sage("ci", "CI", "infra"),
];

test("the picker lists each lead then its open acolytes, which name their lead", () => {
  assert.deepEqual(
    mentionItems(sages, "").map((i) => [i.title, i.subtitle ?? ""]),
    [
      ["Web", "Web app"],
      ["Search", "Acolyte of Web · Search page"],
      ["Infra", ""],
      ["CI", "Acolyte of Infra"],
    ],
  );
});

test("a matching lead brings its acolytes; a matching acolyte comes alone", () => {
  assert.deepEqual(mentionItems(sages, "web").map((i) => i.id), ["web", "search"]);
  assert.deepEqual(mentionItems(sages, "ci").map((i) => i.id), ["ci"]);
  assert.deepEqual(mentionItems(sages, "search page").map((i) => i.id), ["search"]);
});

test("an acolyte's mention names its lead and how to reach it", () => {
  const text = mentionContext(sages[1]!, sages[0]);
  assert.match(text, /acolyte sage "Search" \(id search\), which works under the lead sage "Web" \(id web\)/);
  assert.match(text, /bb sages send search --message-file <path>/);
  assert.doesNotMatch(mentionContext(sages[3]!, undefined), /lead/);
});

type Lane = MentionableEnvoy["lanes"][number];
const lane = (name: string, extra: Partial<Lane> = {}): Lane => ({ name, threadId: null, prs: [], replacedBy: null, ...extra });
const envoy = (id: string, name: string, createdAt: string, extra: Partial<MentionableEnvoy> = {}): MentionableEnvoy => ({
  id, name, lifecycle: "active", issue: null, threadId: null, chatId: null, prs: [], lanes: [], createdAt, ...extra,
});
const envoys = [
  envoy("e1", "Fix swap quotes", "2026-01-01", { issue: { key: "GE-4874", url: "https://linear.app/x/issue/GE-4874" }, chatId: "c1",
    lanes: [lane("wallet", { threadId: "t1", prs: [{ url: "https://github.com/a/b/pull/1" }] }), lane("backend"), lane("Stale-Lane", { replacedBy: "x" })] }),
  envoy("e2", "Parked work", "2026-01-03", { lifecycle: "parked" }),
  envoy("e3", "Booting", "2026-01-02", { lifecycle: "creating", lanes: [lane("a"), lane("b"), lane("c"), lane("d")] }),
  envoy("e4", "Done", "2026-01-04", { lifecycle: "completed" }),
  envoy("e5", "Dropped", "2026-01-05", { lifecycle: "cancelled" }),
  envoy("e6", "Bare", "2025-12-31"),
];

test("the envoy picker lists open Envoys newest first with compact subtitles", () => {
  assert.deepEqual(
    envoyMentionItems(envoys, " ").map((i) => [i.id, i.subtitle, i.icon]),
    [
      ["e2", "Parked", "sages/envoy"],
      ["e3", "Creating · a, b +2", "sages/envoy"],
      ["e1", "[GE-4874] · wallet, backend", "sages/envoy"],
      ["e6", "Envoy", "sages/envoy"],
    ],
  );
});

test("envoys match by name, issue key and live lane names, case-insensitively", () => {
  assert.deepEqual(envoyMentionItems(envoys, "SWAP").map((i) => i.id), ["e1"]);
  assert.deepEqual(envoyMentionItems(envoys, "ge-48").map((i) => i.id), ["e1"]);
  assert.deepEqual(envoyMentionItems(envoys, "Backend").map((i) => i.id), ["e1"]);
  assert.deepEqual(envoyMentionItems(envoys, "stale-lane"), []);
  assert.deepEqual(envoyMentionItems(envoys, "done"), []);
});

test("a chat Envoy's mention lists issue, live lanes and how to reach it", () => {
  const text = envoyMentionContext(envoys[0]!);
  assert.match(text, /the Envoy "Fix swap quotes" \(id e1, active\)/);
  assert.match(text, /Issue: GE-4874 \(https:\/\/linear\.app\/x\/issue\/GE-4874\)/);
  assert.match(text, /- wallet @thread:t1 \(PRs: https:\/\/github\.com\/a\/b\/pull\/1\)/);
  assert.match(text, /- backend\n/);
  assert.doesNotMatch(text, /Stale-Lane/);
  assert.match(text, /bb sages envoy show e1/);
  assert.match(text, /bb sages envoy tell e1 "<message>"/);
});

test("a legacy thread Envoy's mention points at its thread", () => {
  const text = envoyMentionContext(envoy("old", "Legacy", "2026-01-01", { threadId: "t9", prs: [{ url: "https://github.com/a/b/pull/2" }] }));
  assert.match(text, /@thread:t9/);
  assert.match(text, /PRs: https:\/\/github\.com\/a\/b\/pull\/2/);
  assert.match(text, /bb sages envoy show old/);
  assert.match(text, /bb thread tell t9/);
  assert.doesNotMatch(text, /envoy tell/);
});
