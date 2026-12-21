import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WATCHER_SCRIPT } from "./pr-watcher.ts";

const url = "https://github.com/owner/repo/pull/123";
const start = 1_800_000_000_000;
const child = { id: "worker", title: "PR-Handoff: follow up", createdAt: 3 };

function item(id: string, login = "coderabbitai") {
  return { id, author: { login }, body: id, url: url + "#" + id };
}

function setup(context: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "envoy-watch-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "pr-watch-auto_1.json");
  const log = join(cwd, "calls");
  const scripts = {
    shell: 'echo /usr/bin:/bin',
    gh: `echo gh >> calls
      [ "$1 $2" = 'api graphql' ] && [ "$FAIL" != gh ] || exit 1
      echo "$RESPONSE"`,
    bb: `echo "$*" >> calls
      if [ "$2" = list ]; then echo "$THREADS"; fi
      if [ "$2" = tell ] && [ "$FAIL" = tell ]; then exit 1; fi`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(cwd, name), "#!/bin/sh\n" + script, { mode: 0o755 });
  }
  const inline = { isResolved: false, path: "file.ts", line: 8, comments: { nodes: [item("old")] } };
  const failure = { __typename: "CheckRun", name: "build", conclusion: "FAILURE", detailsUrl: "ci/build" };
  const status = { __typename: "StatusContext", state: "ERROR", context: "lint", targetUrl: "ci/lint" };
  const contexts = { nodes: [failure, status] };
  const pr = {
    state: "OPEN", isDraft: false, headRefOid: "abc", url,
    reviewThreads: { nodes: [inline] }, comments: { nodes: [item("existing")] },
    reviews: { nodes: [{ ...item("review"), state: "COMMENTED" }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
  };
  const options = { threads: JSON.stringify([child]), fail: "" };
  function tick(minutes: number) {
    writeFileSync(log, "");
    const script = `Date.now = () => ${start + minutes * 60000};\n` + WATCHER_SCRIPT;
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd, encoding: "utf8", env: {
        PATH: cwd + ":/usr/bin:/bin", SHELL: join(cwd, "shell"),
        BB_PROJECT_ID: "project", BB_AUTOMATION_ID: "auto/1", PR_URL: url,
        ENVOY_THREAD: "lane", NOTICE: "[PR ready] go", HANDOFF_SPECIALIST: "pr-handoff",
        RESPONSE: JSON.stringify({ data: { repository: { pullRequest: pr } } }),
        THREADS: options.threads, FAIL: options.fail,
      },
    });
    if (options.fail) assert.notEqual(result.status, 0);
    else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout + result.stderr, "");
    }
    return readFileSync(log, "utf8").trim();
  }
  const state = () => JSON.parse(readFileSync(file, "utf8"));
  return { pr, inline, contexts, failure, options, tick, state, file };
}

test("draft stays silent; ready seeds all sources and switches to gated cron once", context => {
  const { pr, tick, state } = setup(context);
  pr.isDraft = true;
  assert.equal(tick(0), "gh");
  pr.isDraft = false;
  assert.equal(tick(2), [
    "gh",
    "automation update auto/1 --project project --cron */5 * * * * --timezone UTC",
    "thread tell lane [PR ready] go --mode auto",
  ].join("\n"));
  assert.equal(state().phase, "watch");
  assert.equal(state().readyAt, start + 120000);
  const seeded = ["check:abc:build", "check:abc:lint", "existing", "old", "review"];
  assert.deepEqual(state().seenIds.sort(), seeded);
  assert.equal(tick(5), "");
  assert.equal(tick(10), "gh");
});

test("new feedback retries delivery, wakes the newest matching child, then verifies its cache", context => {
  const { pr, tick, inline, contexts, failure, state, options } = setup(context);
  options.threads = JSON.stringify([
    { ...child, id: "older", createdAt: 1, title: "pr-handoff - task" }, child,
    { ...child, id: "other", createdAt: 4, title: "pr-handoff-extra" },
  ]);
  tick(0);
  tick(60);

  inline.comments.nodes.push(item("inline"));
  pr.comments.nodes.push(item("conversation", "specter"));
  pr.reviews.nodes.push({ ...item("request"), state: "CHANGES_REQUESTED", body: "" });
  contexts.nodes.push({ ...failure, name: "test", conclusion: "TIMED_OUT" });

  const before = state();
  for (const failureMode of ["gh", "tell"]) {
    options.fail = failureMode;
    tick(75);
    assert.deepEqual(state(), before);
  }

  options.fail = "";
  const calls = tick(75);
  assert.match(calls, /--parent-thread lane --json/);
  assert.match(calls, /thread tell worker \[PR update\].*pull\/123 @ abc/);
  assert.match(calls, /file.ts:8 @coderabbitai .*#inline/);
  assert.match(calls, /CHANGES_REQUESTED .*#request/);
  assert.match(calls, /@specter .*#conversation/);
  assert.match(calls, /Failed: test ci\/build/);
  assert.doesNotMatch(calls, /#old|#existing|Failed: lint/);
  assert.equal(state().delaySec, 300);
  assert.equal(tick(80), "gh");

  pr.comments.nodes.push(item("again"));
  assert.match(tick(85), /--thread worker --json\nthread tell worker/);

  options.threads = JSON.stringify([{ ...child, archivedAt: 5 }, { ...child, id: "gone", deletedAt: 6 }]);
  pr.comments.nodes.push(item("fallback"));
  assert.match(tick(90), /thread tell lane \[PR update\][\s\S]*forward to pr-handoff/);
});

test("resolved, empty, preview and merge gate events stay quiet; redraft defers alerts", context => {
  const { pr, tick, inline, contexts, failure } = setup(context);
  tick(0);
  inline.isResolved = true;
  inline.comments.nodes.push(item("resolved"));
  pr.reviews.nodes.push({ ...item("empty"), state: "APPROVED", body: "  " });
  pr.comments.nodes.push(item("deploy", "vercel"));
  contexts.nodes.push({ ...failure, name: "PR is mergeable: main" });
  assert.equal(tick(5), "gh");
  pr.isDraft = true;
  pr.comments.nodes.push(item("later"));
  assert.equal(tick(10), "gh");
  pr.isDraft = false;
  assert.match(tick(15), /thread tell worker \[PR update\]/);
});

test("quiet polls back off to four hours; head alone resets and new SHA failures wake", context => {
  const { pr, tick, state, contexts, failure } = setup(context);
  contexts.nodes = [];
  tick(0);
  let minute = 55;
  for (const delay of [5, 15, 30, 60, 120, 240, 240]) {
    assert.equal(tick(minute), "gh");
    assert.equal(state().delaySec, delay * 60);
    minute += delay;
    assert.equal(tick(minute - 1), "");
  }
  pr.headRefOid = "new";
  assert.equal(tick(minute), "gh");
  assert.equal(state().delaySec, 300);
  assert.equal(state().lastActivityAt, start + minute * 60000);
  contexts.nodes.push(failure);
  assert.match(tick(minute + 5), /Failed: build/);
  assert.ok(state().seenIds.includes("check:new:build"));
});

for (const terminal of ["CLOSED", "MERGED"]) {
  test(terminal + " removes state and automation", context => {
    const { pr, tick, file } = setup(context);
    tick(0);
    assert.ok(existsSync(file));
    pr.state = terminal;
    assert.equal(tick(5), "gh\nautomation delete auto/1 --project project --yes");
    assert.ok(!existsSync(file));
  });
}
