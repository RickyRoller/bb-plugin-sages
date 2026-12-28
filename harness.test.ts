import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { directCall, MissingCli, runDirect } from "./harness.ts";

test("each provider with a print mode maps to a tool-less CLI call", () => {
  const claude = directCall(
    { providerId: "claude-code", model: "m", reasoningLevel: "ultracode" },
    "SYS",
    "PROMPT",
    "/tmp/x",
  )!;
  assert.equal(claude.command, "claude");
  assert.deepEqual(claude.args.slice(claude.args.indexOf("--tools"), claude.args.indexOf("--tools") + 2), ["--tools", ""]);
  assert.ok(!claude.args.includes("--effort"), "levels claude lacks are left out");
  assert.equal(claude.stdin, "PROMPT");

  const codex = directCall(
    { providerId: "codex", model: "m", reasoningLevel: "low" },
    "SYS",
    "PROMPT",
    "/tmp/x",
  )!;
  assert.equal(codex.command, "codex");
  assert.ok(codex.args.includes('model_reasoning_effort="low"'));
  assert.equal(codex.stdin, "SYS\n\nPROMPT");
  assert.equal(codex.outputFile, "/tmp/x/answer.txt");

  const pi = directCall(
    { providerId: "pi", model: "or/m", reasoningLevel: "none" },
    "SYS",
    "PROMPT",
    "/tmp/x",
  )!;
  assert.ok(pi.args.includes("or/m:off"));
  assert.ok(pi.args.includes("--no-tools"));

  const agy = directCall(
    { providerId: "antigravity", model: "gemini-helium", reasoningLevel: "low" },
    "SYS",
    "PROMPT",
    "/tmp/x",
  )!;
  assert.equal(agy.command, "agy");
  assert.deepEqual(agy.args.slice(agy.args.indexOf("--model"), agy.args.indexOf("--model") + 2), ["--model", "gemini-helium"]);
  assert.deepEqual(agy.args.slice(agy.args.indexOf("--effort"), agy.args.indexOf("--effort") + 2), ["--effort", "low"]);
  assert.ok(agy.args.includes("--disable-slash-commands"));
  assert.deepEqual(JSON.parse(agy.stdin), {
    event: "user",
    message: { content: "SYS\n\nPROMPT" },
  });

  const acpAgy = directCall(
    { providerId: "acp-antigravity", model: "claude-sonnet-5-5", reasoningLevel: "none" },
    "SYS",
    "PROMPT",
    "/tmp/x",
  )!;
  assert.equal(acpAgy.command, "agy");
  assert.ok(!acpAgy.args.includes("--effort"), "levels agy lacks are left out");

  assert.equal(
    directCall({ providerId: "acp-cursor", model: "m", reasoningLevel: "low" }, "S", "P", "/tmp/x"),
    null,
  );
});

test("a direct call finds the CLI on the user's shell PATH and reads its answer", async () => {
  const bin = await mkdtemp(join(tmpdir(), "sages-harness-"));
  const shell = process.env.SHELL;
  try {
    // A fake shell whose PATH holds only the fake CLI and the system tools.
    await writeFile(join(bin, "shell"), `#!/bin/sh\nprintf '\\n%s' "${bin}:/usr/bin:/bin"\n`);
    // A fake claude that echoes its system prompt and stdin.
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh\nwhile [ "$1" != "--system-prompt" ]; do shift; done\nprintf '%s|' "$2"; cat\n`,
    );
    // A fake agy that speaks stream-json NDJSON.
    await writeFile(
      join(bin, "agy"),
      `#!/bin/sh
line=$(cat)
if printf '%s' "$line" | grep -q "FAIL"; then
  printf '{"event":"result","result":{"status":"ERROR","error":"bad input"}}\\n'
  exit 0
fi
printf '{"event":"init","init":{"model":"m"}}\\n'
printf '{"event":"result","result":{"status":"SUCCESS","response":"summarized"}}\\n'
`,
    );
    await chmod(join(bin, "shell"), 0o755);
    await chmod(join(bin, "claude"), 0o755);
    await chmod(join(bin, "agy"), 0o755);
    process.env.SHELL = join(bin, "shell");
    const signal = AbortSignal.timeout(10_000);
    assert.equal(
      await runDirect({ providerId: "claude-code", model: "m", reasoningLevel: "low" }, "SYS", "hello", signal),
      "SYS|hello",
    );
    assert.equal(
      await runDirect({ providerId: "antigravity", model: "m", reasoningLevel: "low" }, "SYS", "hello", signal),
      "summarized",
    );
    await assert.rejects(
      runDirect({ providerId: "antigravity", model: "m", reasoningLevel: "low" }, "SYS", "FAIL", signal),
      /bad input/,
    );
    await assert.rejects(
      runDirect({ providerId: "pi", model: "m", reasoningLevel: "low" }, "S", "P", signal),
      MissingCli,
    );
    assert.equal(
      await runDirect({ providerId: "acp-cursor", model: "m", reasoningLevel: "low" }, "S", "P", signal),
      null,
    );
  } finally {
    process.env.SHELL = shell;
    await rm(bin, { recursive: true, force: true });
  }
});
