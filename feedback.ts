// The report_feedback tool: Envoys, their lanes and specialist threads file
// friction with the dev setup (plugins, skills, scripts, prompts, workflows)
// into one sage or acolyte chosen in the settings. A report is appended to
// that sage's chat silently: it starts no turn and only marks the sage unread.
import { z } from "zod";

export const FEEDBACK_TOOL = "report_feedback";

export const FEEDBACK_DESCRIPTION =
  "Log friction, a bug or a gap in the dev setup or tooling (plugins, harnesses, skills, scripts, environments, prompts, workflows) to the configured feedback inbox. Not for bugs in the code you are working on, and not for task blockers. Fire-and-forget: returns at once; continue your task.";

export const FEEDBACK_INSTRUCTIONS = `report_feedback logs tooling and setup friction for whoever maintains your dev setup. Use it only when the setup itself got in your way: a plugin, harness, skill, script, environment, prompt or workflow that was broken, confusing, missing or wrong. Never use it for bugs in the codebase you are changing, failing tests, or blockers in your task; handle those as usual. One report per distinct problem, with the command, tool, path or error involved. It is silent and returns at once: do not wait for a reply, and continue your task.`;

export const feedbackParameters = z.object({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("One line naming the tooling or setup friction"),
  details: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "What happened, what you expected, and the command, tool, path or error involved",
    ),
  kind: z
    .enum(["bug", "friction", "missing_tool", "prompt_gap"])
    .default("friction"),
});
export type FeedbackInput = z.infer<typeof feedbackParameters>;

interface TargetCandidate {
  id: string;
  envoyId: string | null;
  archivedAt: string | null;
}

/** The chosen inbox, if it is still an open sage or acolyte; otherwise none. */
export function feedbackTarget<T extends TargetCandidate>(
  sages: readonly T[],
  targetId: string | null,
): T | null {
  if (targetId === null) return null;
  const target = sages.find((each) => each.id === targetId);
  return target && target.envoyId === null && target.archivedAt === null
    ? target
    : null;
}

/** Who filed a report, as far as could be found out. */
export interface FeedbackCaller {
  threadId: string;
  role: "envoy" | "lane" | "specialist" | null;
  /** The Envoy the caller is, or a lane or specialist works for. */
  envoy?: string | null;
  /** The lane the caller is, or a specialist works for. */
  lane?: string | null;
  specialist?: string | null;
  title?: string | null;
  project?: string | null;
  provider?: string | null;
}

const quoted = (value: string) => `"${value.replace(/\s+/g, " ").trim()}"`;

/** The entry appended to the inbox's chat. */
export function formatFeedback(input: FeedbackInput, caller: FeedbackCaller): string {
  const scope = [
    caller.lane ? `lane ${quoted(caller.lane)}` : null,
    caller.envoy ? `Envoy ${quoted(caller.envoy)}` : null,
  ]
    .filter(Boolean)
    .join(" of ");
  const from = [`From: @thread:${caller.threadId}`];
  if (caller.role === "specialist")
    from.push(
      `specialist ${caller.specialist ? quoted(caller.specialist) : "(unknown)"}${scope ? ` for ${scope}` : ""}`,
    );
  else if (scope) from.push(caller.role === "envoy" ? `${scope} chat` : scope);
  if (caller.title) from.push(`thread ${quoted(caller.title)}`);
  if (caller.project) from.push(`project ${quoted(caller.project)}`);
  if (caller.provider) from.push(`provider ${caller.provider}`);
  return [
    `[feedback ${input.kind}] ${input.summary.replace(/\s+/g, " ")}`,
    from.join(" · "),
    input.details,
  ].join("\n");
}
