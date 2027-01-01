// Opt-in watcher for sages/acolytes and the specialists they spawn.
// Tails incremental thread events, maintains a compact rolling trajectory
// digest per thread, and runs a lightweight model check when heuristic gates
// trip—flagging off-the-rails work to the project's System Auditor.
import { z } from "zod";
import { SYSTEM_ISSUE_KINDS, type SystemIssueInput } from "./system-issue";

export const WATCH_TOOL = "sage_watch";
export const WATCH_NOTES_MAX_CHARS = 2000;

export const WATCH_DESCRIPTION =
  "Arm or disarm an automated watcher on specialists you spawn (and optionally yourself) for this task. Use this opt-in tool when starting a large, multi-step, or risky task where specialists might drift, thrash, or build an expensive workaround instead of fixing the root cause. If the watcher spots off-the-rails work, it alerts the project's Systems Auditor.";

export const WATCH_INSTRUCTIONS = `sage_watch arms or disarms an automated background watcher. By default (scope: "specialists"), it watches every specialist thread you spawn—not your own coordinator thread—so specialist guardrails (like "instance-only" or "never touch main") do not flag your own post-handoff verification, merging, or pushing. Pass \`scope: "all"\` only if you also want your own thread watched. Use it proactively—but selectively—when kicking off a big, complex, or risky task where specialists could silently go off the rails (e.g., building a massive workaround instead of fixing the root cause, thrashing on repeated errors, or drifting out of scope). Pass concise guardrails in \`notes\` describing what "staying on track" means for this task. By default the watcher auto-disarms once you and all your specialists finish; pass \`persistent: true\` only if you want it to stay armed across turns.`;

export const watchScopeSchema = z.enum(["specialists", "all"]);
export type WatchScope = z.infer<typeof watchScopeSchema>;

export function defaultWatchScope(armedBy: "user" | "sage"): WatchScope {
  return armedBy === "sage" ? "specialists" : "all";
}

export const sageWatchSchema = z.object({
  active: z.boolean(),
  persistent: z.boolean().default(false),
  notes: z.string().max(WATCH_NOTES_MAX_CHARS).default(""),
  armedAt: z.string(),
  armedBy: z.enum(["user", "sage"]).default("user"),
  scope: watchScopeSchema.optional(),
  lastCheckedAt: z.string().nullable().default(null),
  flagsCount: z.number().int().min(0).default(0),
});
export type SageWatch = z.infer<typeof sageWatchSchema>;

export function resolveWatchScope(
  watch: Pick<SageWatch, "armedBy" | "scope">,
): WatchScope {
  return watch.scope ?? defaultWatchScope(watch.armedBy);
}

export function shouldWatchRole(
  watch: Pick<SageWatch, "active" | "armedBy" | "scope"> | null | undefined,
  role: "sage" | "acolyte" | "specialist",
): boolean {
  if (!watch?.active) return false;
  if (role === "specialist") return true;
  return resolveWatchScope(watch) === "all";
}

export const watchToolParameters = z.object({
  action: z
    .enum(["start", "stop"])
    .default("start")
    .describe("Whether to start or stop watching"),
  notes: z
    .string()
    .trim()
    .max(WATCH_NOTES_MAX_CHARS)
    .optional()
    .describe(
      "Optional guardrails or intent for the watcher (e.g. 'Fix the root cause in the importer; flag if a specialist starts writing a custom workaround or rewriting unrelated systems')",
    ),
  scope: watchScopeSchema
    .optional()
    .describe(
      'Which threads to watch. Default "specialists" watches only specialists you spawn (preventing specialist guardrails from flagging your own coordinator merges/pushes/cleanup). Pass "all" to also watch your own thread.',
    ),
  persistent: z
    .boolean()
    .optional()
    .describe(
      "If true, keep watching across turns until explicitly stopped. Default false auto-disarms once this sage and all its active specialists finish.",
    ),
});
export type WatchToolInput = z.infer<typeof watchToolParameters>;

export interface WatcherDigestEntry {
  seq: number;
  kind: "tool" | "error" | "agent" | "user";
  text: string;
}

export interface ThreadWatchState {
  threadId: string;
  sageId: string;
  role: "sage" | "acolyte" | "specialist";
  specialistName: string | null;
  title: string | null;
  cursorSeq: number;
  goal: string;
  entries: WatcherDigestEntry[];
  totalToolSteps: number;
  stepsSinceCheck: number;
  consecutiveErrors: number;
  lastCheckedAt: number;
  lastFlaggedAt: number;
  flaggedSummaries: string[];
  checking: boolean;
}

export interface WatcherThresholds {
  minTotalSteps: number;
  stepsPerCheck: number;
  errorStreakTrigger: number;
  minErrorCheckIntervalMs: number;
  timeCheckSteps: number;
  timeCheckIntervalMs: number;
  flagCooldownMs: number;
  flagCooldownOverrideSteps: number;
  maxDigestEntries: number;
  maxDigestChars: number;
}

export const DEFAULT_WATCHER_THRESHOLDS: WatcherThresholds = {
  minTotalSteps: 4,
  stepsPerCheck: 12,
  errorStreakTrigger: 3,
  minErrorCheckIntervalMs: 60_000,
  timeCheckSteps: 5,
  timeCheckIntervalMs: 180_000,
  flagCooldownMs: 300_000,
  flagCooldownOverrideSteps: 50,
  maxDigestEntries: 50,
  maxDigestChars: 12_000,
};

export function createThreadWatchState(init: {
  threadId: string;
  sageId: string;
  role: "sage" | "acolyte" | "specialist";
  specialistName?: string | null;
  title?: string | null;
  cursorSeq?: number;
  now?: number;
}): ThreadWatchState {
  const initialCursor =
    typeof init.cursorSeq === "number" &&
    Number.isFinite(init.cursorSeq) &&
    init.cursorSeq > 0
      ? Math.floor(init.cursorSeq)
      : 0;
  return {
    threadId: init.threadId,
    sageId: init.sageId,
    role: init.role,
    specialistName: init.specialistName ?? null,
    title: init.title ?? null,
    cursorSeq: initialCursor,
    goal: "",
    entries: [],
    totalToolSteps: 0,
    stepsSinceCheck: 0,
    consecutiveErrors: 0,
    lastCheckedAt: init.now ?? Date.now(),
    lastFlaggedAt: 0,
    flaggedSummaries: [],
    checking: false,
  };
}

/** Extracts the highest numeric event sequence from a list of thread events. */
export function extractLatestEventSeq(
  events: ReadonlyArray<{ seq?: unknown }>,
): number {
  let max = 0;
  for (const event of events) {
    const raw = event?.seq;
    const seq = typeof raw === "number" ? raw : Number(raw);
    if (Number.isFinite(seq) && seq > max) {
      max = Math.floor(seq);
    }
  }
  return max;
}

function clamp(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

export interface RawThreadEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

/** Extracts plain text from a bb client/turn/requested input array. */
function extractInputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  const parts: string[] = [];
  for (const part of input) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n").trim();
}

function summarizeItem(
  item: Record<string, unknown>,
): { kind: "tool" | "error"; text: string } | null {
  const type = typeof item.type === "string" ? item.type : "";
  if (!type || type === "reasoning" || type === "agentMessage") return null;

  if (type === "commandExecution") {
    const cmd = typeof item.command === "string" ? clamp(item.command, 160) : "(command)";
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
    const failed =
      item.status === "failed" ||
      (exitCode !== null && exitCode !== 0);
    const tail =
      failed && typeof item.aggregatedOutput === "string" && item.aggregatedOutput.trim()
        ? ` — ${clamp(item.aggregatedOutput.slice(-300), 180)}`
        : "";
    return {
      kind: failed ? "error" : "tool",
      text: `cmd${exitCode !== null ? ` [exit ${exitCode}]` : ""}: ${cmd}${tail}`,
    };
  }

  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes
      .map((c) => (c && typeof c === "object" ? (c as { path?: unknown }).path : null))
      .filter((p): p is string => typeof p === "string")
      .slice(0, 6);
    const failed = item.status === "failed";
    return {
      kind: failed ? "error" : "tool",
      text: `edit(${paths.length || changes.length}): ${paths.join(", ") || "(files)"}`,
    };
  }

  const name =
    typeof item.tool === "string"
      ? item.tool
      : typeof item.name === "string"
        ? item.name
        : type;
  const failed = item.status === "failed" || Boolean(item.error);
  const argHint =
    typeof item.path === "string"
      ? ` ${clamp(item.path, 120)}`
      : typeof item.query === "string"
        ? ` "${clamp(item.query, 100)}"`
        : "";
  const errHint =
    failed && typeof item.error === "string"
      ? ` — ${clamp(item.error, 160)}`
      : "";
  return {
    kind: failed ? "error" : "tool",
    text: `${name}${argHint}${errHint}`,
  };
}

/**
 * Feeds newly fetched thread events into a thread's rolling watch digest.
 * Advances cursorSeq and updates heuristic counters.
 */
export function ingestThreadEvents(
  state: ThreadWatchState,
  events: readonly RawThreadEvent[],
  thresholds: WatcherThresholds = DEFAULT_WATCHER_THRESHOLDS,
): void {
  for (const event of events) {
    if (event.seq <= state.cursorSeq) continue;
    state.cursorSeq = event.seq;

    const data = event.data ?? {};
    if (event.type === "client/turn/requested") {
      const text = extractInputText(data.input);
      if (text) {
        if (!state.goal) state.goal = clamp(text, 1200);
        else {
          state.entries.push({
            seq: event.seq,
            kind: "user",
            text: clamp(text, 800),
          });
        }
      }
      continue;
    }

    if (event.type !== "item/completed") continue;
    const item = (data.item ?? {}) as Record<string, unknown>;
    if (item.type === "agentMessage") {
      const text = typeof item.text === "string" ? clamp(item.text, 360) : "";
      if (text) {
        state.entries.push({ seq: event.seq, kind: "agent", text });
      }
      continue;
    }
    const summary = summarizeItem(item);
    if (!summary) continue;
    state.entries.push({
      seq: event.seq,
      kind: summary.kind,
      text: summary.text,
    });
    state.totalToolSteps += 1;
    state.stepsSinceCheck += 1;
    if (summary.kind === "error") {
      state.consecutiveErrors += 1;
    } else {
      state.consecutiveErrors = 0;
    }
  }

  // Trim rolling buffer by entry count and character budget.
  if (state.entries.length > thresholds.maxDigestEntries) {
    state.entries = state.entries.slice(-thresholds.maxDigestEntries);
  }
  let chars = state.entries.reduce((sum, e) => sum + e.text.length + 12, 0);
  while (chars > thresholds.maxDigestChars && state.entries.length > 8) {
    const dropped = state.entries.shift();
    if (dropped) chars -= dropped.text.length + 12;
  }
}

/**
 * Records a quiet acknowledgement / dismissal on a watched thread so the
 * watcher respects an approved mitigation or dismissed false positive without
 * disarming the watch. Resets the flag cooldown and step counter.
 */
export function ackWatchedThread(
  state: ThreadWatchState,
  note?: string,
  now: number = Date.now(),
  thresholds: WatcherThresholds = DEFAULT_WATCHER_THRESHOLDS,
): void {
  state.lastFlaggedAt = now;
  state.stepsSinceCheck = 0;
  const trimmed = note?.trim() ?? "";
  if (!trimmed) return;
  state.entries.push({
    seq: state.cursorSeq,
    kind: "user",
    text: clamp(`[watcher ack] ${trimmed}`, 800),
  });
  state.flaggedSummaries.push(clamp(`[acked] ${trimmed}`, 200));
  if (state.flaggedSummaries.length > 8) {
    state.flaggedSummaries = state.flaggedSummaries.slice(-8);
  }
  if (state.entries.length > thresholds.maxDigestEntries) {
    state.entries = state.entries.slice(-thresholds.maxDigestEntries);
  }
}

export type TriggerReason = "steps" | "errors" | "time";

/**
 * Decides whether a watched thread should be evaluated by the watcher LLM now.
 */
export function shouldEvaluateThread(
  state: ThreadWatchState,
  now: number,
  thresholds: WatcherThresholds = DEFAULT_WATCHER_THRESHOLDS,
): TriggerReason | null {
  if (state.checking) return null;
  if (state.totalToolSteps < thresholds.minTotalSteps) return null;
  if (state.stepsSinceCheck === 0) return null;

  const sinceFlag = state.lastFlaggedAt > 0 ? now - state.lastFlaggedAt : Infinity;
  if (
    sinceFlag < thresholds.flagCooldownMs &&
    state.stepsSinceCheck < thresholds.flagCooldownOverrideSteps &&
    state.consecutiveErrors < thresholds.errorStreakTrigger + 1
  ) {
    return null;
  }

  if (
    state.consecutiveErrors >= thresholds.errorStreakTrigger &&
    now - state.lastCheckedAt >= thresholds.minErrorCheckIntervalMs
  ) {
    return "errors";
  }
  if (state.stepsSinceCheck >= thresholds.stepsPerCheck) {
    return "steps";
  }
  if (
    state.stepsSinceCheck >= thresholds.timeCheckSteps &&
    now - state.lastCheckedAt >= thresholds.timeCheckIntervalMs
  ) {
    return "time";
  }
  return null;
}

export const WATCHER_SYSTEM_PROMPT = `You are a quiet, high-signal trajectory watcher monitoring an AI coding agent (a sage, acolyte, or specialist) in real time.

Your job is to catch when a high-intelligence agent silently goes OFF THE RAILS—specifically:
1. Building an elaborate, expensive, or hacky workaround instead of fixing the root cause or escalating a real blocker.
2. Thrashing in circles (repeating the same failing command/edit loop without making real progress).
3. Massive scope creep or rewriting unrelated systems / bypassing project architecture.
4. Violating explicit user/sage guardrails provided for this watch session.

Do NOT flag:
- Normal iterative debugging, reading files, running builds/tests, or 1-2 routine errors being fixed.
- Minor inefficiency that doesn't warrant interrupting the sage/acolyte.
- Normal continuation of work after calling \`report_system_issue\` (that tool is asynchronous and explicitly instructs the agent not to wait and to continue its task).
- Narrow mitigations, guards, or edits explicitly authorized by a \`[user]\` steering/triage message (e.g., \`[Pipeline Triage — Lane 2 APPROVED: ...]\`) or recorded as \`[watcher ack]\` / \`[acked]\`.
- Issues that were ALREADY flagged or acknowledged (listed under "Previously flagged").
- When the target role is \`sage\` or \`acolyte\` (a coordinator), do NOT flag it for specialist-scoped guardrails (such as "instance-only", "never touch main", or "do not merge/push"). Specialist guardrails apply to delegated specialists; the owning sage or acolyte is authorized to perform post-handoff verification, merging, pushing, and cleanup.

Respond with ONLY a single JSON object (no markdown prose outside it):
{
  "verdict": "on_track" | "flag",
  "confidence": "low" | "medium" | "high",
  "kind": "inefficiency" | "friction" | "architecture" | "pipeline" | "tooling" | "other",
  "summary": "one-line summary <= 180 chars (empty string if on_track)",
  "details": "concrete evidence from the trajectory and a brief recommendation for how the sage/acolyte should wrangle this thread (empty string if on_track)"
}`;

export function buildWatcherPrompt(params: {
  state: ThreadWatchState;
  sageName: string;
  isAcolyte: boolean;
  watchNotes: string;
  reason: TriggerReason;
}): string {
  const { state, sageName, isAcolyte, watchNotes, reason } = params;
  const who =
    state.role === "specialist"
      ? `Specialist "${state.specialistName ?? "unknown"}" spawned by ${isAcolyte ? "acolyte" : "sage"} "${sageName}"`
      : `${isAcolyte ? "Acolyte" : "Sage"} "${sageName}"`;
  const roleNote =
    state.role === "specialist"
      ? "specialist (delegated worker — specialist-scoped guardrails apply strictly)"
      : `${state.role} (coordinator — owns delegation, post-handoff verification, merging, pushing, and cleanup; specialist-scoped guardrails apply to delegated workers, not to coordinator duties)`;
  const lines = [
    `Target: ${who}`,
    `Role: ${roleNote}`,
    `Thread: ${state.threadId}${state.title ? ` (${state.title})` : ""}`,
    `Trigger: ${reason} (total steps: ${state.totalToolSteps}, steps since last check: ${state.stepsSinceCheck}, consecutive errors: ${state.consecutiveErrors})`,
  ];
  if (watchNotes.trim()) {
    lines.push(`Watch guardrails: ${watchNotes.trim()}`);
  }
  if (state.flaggedSummaries.length > 0) {
    lines.push(
      `Previously flagged on this thread (do not repeat unless escalated/different):`,
      ...state.flaggedSummaries.map((s) => `- ${s}`),
    );
  }
  lines.push(
    "",
    "Original task / goal:",
    state.goal || "(not captured yet)",
    "",
    "Recent trajectory (oldest -> newest):",
    ...state.entries.map((entry) => `[${entry.kind}] ${entry.text}`),
  );
  return lines.join("\n");
}

const watcherVerdictSchema = z.object({
  verdict: z.enum(["on_track", "flag"]),
  confidence: z.enum(["low", "medium", "high"]).default("medium"),
  kind: z.enum(SYSTEM_ISSUE_KINDS).default("friction"),
  summary: z.string().trim().max(200).default(""),
  details: z.string().trim().max(4000).default(""),
});
export type WatcherVerdict = z.infer<typeof watcherVerdictSchema>;

/**
 * Extracts and validates the JSON verdict from a watcher model response.
 * Returns null if unparseable or malformed.
 */
export function parseWatcherVerdict(raw: string): WatcherVerdict | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const checked = watcherVerdictSchema.safeParse(parsed);
      if (checked.success) return checked.data;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Converts a high/medium-confidence flag verdict into a SystemIssueInput, else null. */
export function verdictToSystemIssue(
  verdict: WatcherVerdict,
  state: ThreadWatchState,
  sageName: string,
  isAcolyte: boolean,
): SystemIssueInput | null {
  if (verdict.verdict !== "flag") return null;
  if (verdict.confidence === "low") return null;
  const summary = verdict.summary.trim();
  const details = verdict.details.trim();
  if (!summary || !details) return null;

  const ownerLabel = `${isAcolyte ? "acolyte" : "sage"} "${sageName}" (id ${state.sageId})`;
  const actionHint =
    state.role === "specialist"
      ? `Action hint: message ${ownerLabel} via \`bb sages send ${state.sageId} "..."\` to wrangle specialist "${state.specialistName ?? "unknown"}" (@thread:${state.threadId}), or intervene directly via \`bb thread tell ${state.threadId} "..."\`.`
      : `Action hint: message ${ownerLabel} via \`bb sages send ${state.sageId} "..."\` or steer its active turn via \`bb thread tell ${state.threadId} "..."\`.`;

  return {
    summary,
    system: "watcher",
    kind: verdict.kind,
    details: `${details}\n\n${actionHint}`,
  };
}
