// The report_system_issue tool: threads in a configured project report
// inefficiencies, friction, architectural bottlenecks, or pipeline/system
// problems directly to that project's configured auditor sage/acolyte.
// Unlike report_feedback (silent dev-tooling inbox), this actively delivers
// the report so the auditor wakes up and triages it.
import { z } from "zod";

export const SYSTEM_ISSUE_TOOL = "report_system_issue";

export const SYSTEM_ISSUE_KINDS = [
  "inefficiency",
  "friction",
  "architecture",
  "pipeline",
  "tooling",
  "other",
] as const;

export const SYSTEM_ISSUE_DESCRIPTION =
  "Report a systemic inefficiency, friction, architectural bottleneck, pipeline issue, or workflow problem to this project's Systems Auditor. Not for routine code bugs you are already fixing or normal task blockers. Delivers immediately to the auditor and returns at once; continue your task.";

export const SYSTEM_ISSUE_INSTRUCTIONS = `report_system_issue sends a report to this project's Systems Auditor when you encounter a real inefficiency, recurring friction, architectural bottleneck, pipeline or workflow problem, bloated process, or systemic issue in the project. Include concrete evidence: exact file paths, commands, logs, metrics, or observed bottlenecks, and name the system or area affected. Use it for systemic problems worth auditing—not routine code bugs you are already fixing or normal task blockers. File one report per distinct systemic issue. It delivers asynchronously and returns at once: do not wait for a reply, and continue your task.`;

export const systemIssueParameters = z.object({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("One-line summary of the system inefficiency, friction, or problem"),
  system: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "System, pipeline, or subsystem affected (e.g. 'animation pipeline', 'GAS combat', 'Lore instances', 'PCG')",
    ),
  kind: z
    .enum(SYSTEM_ISSUE_KINDS)
    .default("friction")
    .describe("Category of the systemic issue"),
  details: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "Concrete evidence: what happened, where (exact file paths, commands, logs, metrics), impact, and any suggested direction",
    ),
});
export type SystemIssueInput = z.infer<typeof systemIssueParameters>;

interface TargetCandidate {
  id: string;
  envoyId: string | null;
  archivedAt: string | null;
}

/** The chosen project auditor, if it is still an open non-Envoy sage or acolyte; otherwise none. */
export function systemIssueTarget<T extends TargetCandidate>(
  sages: readonly T[],
  targetsByProject: Readonly<Record<string, string>>,
  projectId: string | null,
): T | null {
  if (!projectId) return null;
  const targetId = targetsByProject[projectId];
  if (!targetId) return null;
  const target = sages.find((each) => each.id === targetId);
  return target && target.envoyId === null && target.archivedAt === null
    ? target
    : null;
}

/** Who filed a system issue report, as far as could be found out. */
export interface SystemIssueCaller {
  threadId: string;
  role: "sage" | "acolyte" | "envoy" | "lane" | "specialist" | "thread" | "watcher";
  sageName?: string | null;
  envoy?: string | null;
  lane?: string | null;
  specialist?: string | null;
  title?: string | null;
  project?: string | null;
  provider?: string | null;
  /** When filed by the automated watcher: which sage/acolyte owns the watched thread. */
  watchedOwner?: {
    sageId: string;
    sageName: string;
    isAcolyte: boolean;
  } | null;
}

const quoted = (value: string) => `"${value.replace(/\s+/g, " ").trim()}"`;
const singleLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** Short notice shown when delivering the report into the auditor's thread. */
export function formatSystemIssueNotice(input: SystemIssueInput): string {
  const area = input.system ? ` [${singleLine(input.system)}]` : "";
  return `System issue (${input.kind})${area}: ${singleLine(input.summary)}`;
}

/** Full report entry logged to the auditor's chat and delivered to its turn. */
export function formatSystemIssue(
  input: SystemIssueInput,
  caller: SystemIssueCaller,
): string {
  const scope = [
    caller.lane ? `lane ${quoted(caller.lane)}` : null,
    caller.envoy ? `Envoy ${quoted(caller.envoy)}` : null,
  ]
    .filter(Boolean)
    .join(" of ");
  const from = [`From: @thread:${caller.threadId}`];
  if (caller.role === "watcher") {
    const owner = caller.watchedOwner
      ? ` for ${caller.watchedOwner.isAcolyte ? "acolyte" : "sage"} ${quoted(caller.watchedOwner.sageName)} (${caller.watchedOwner.sageId})`
      : "";
    from.push(
      caller.specialist
        ? `watcher on specialist ${quoted(caller.specialist)}${owner}`
        : `watcher${owner}`,
    );
  } else if (caller.role === "specialist") {
    from.push(
      `specialist ${caller.specialist ? quoted(caller.specialist) : "(unknown)"}${scope ? ` for ${scope}` : ""}`,
    );
  } else if (caller.role === "acolyte") {
    from.push(`acolyte ${caller.sageName ? quoted(caller.sageName) : "(unknown)"}`);
  } else if (caller.role === "sage") {
    from.push(`sage ${caller.sageName ? quoted(caller.sageName) : "(unknown)"}`);
  } else if (scope) {
    from.push(caller.role === "envoy" ? `${scope} chat` : scope);
  }
  if (input.system) from.push(`system ${quoted(input.system)}`);
  if (caller.title && caller.role !== "sage" && caller.role !== "acolyte") {
    from.push(`thread ${quoted(caller.title)}`);
  }
  if (caller.project) from.push(`project ${quoted(caller.project)}`);
  if (caller.provider) from.push(`provider ${caller.provider}`);
  return [
    `[system-issue ${input.kind}] ${singleLine(input.summary)} (thread ${caller.threadId})`,
    from.join(" · "),
    input.details,
  ].join("\n");
}

export interface ParsedSystemIssue {
  kind: string;
  summary: string;
  threadId: string;
  meta: string | null;
  details: string | null;
}

const SYSTEM_ISSUE_HEAD = /^\[system-issue ([^\]]+)\] (.+) \(thread (\S+)\)$/u;

/** Parses a `[system-issue ...]` work log entry for UI rendering. */
export function parseSystemIssueWorkLine(text: string): ParsedSystemIssue | null {
  const [first = "", second = "", ...rest] = text.split("\n");
  const match = SYSTEM_ISSUE_HEAD.exec(first);
  if (!match) return null;
  const [, kind, summary, threadId] = match;
  if (!kind || !summary || !threadId) return null;
  const hasMeta = second.startsWith("From:");
  const meta = hasMeta ? second : null;
  const detailsLines = hasMeta ? rest : [second, ...rest];
  const details = detailsLines.join("\n").trim() || null;
  return { kind, summary, threadId, meta, details };
}

// Keep the persisted line intact. Unknown fields remain available in details.
export function systemIssueSource({ meta, threadId }: ParsedSystemIssue) {
  const fields: Record<string, string> = {};
  const extra: string[] = [];
  const [head, ...parts] = meta?.split(" · ") ?? [];
  if (head !== `From: @thread:${threadId}`) {
    if (meta) extra.push(meta);
  } else {
    for (const part of parts) {
      const field = /^(system|thread|project) "(.+)"$|^(provider) (.+)$/u.exec(part);
      if (field) {
        const key = field[1] ?? field[3];
        if (!fields[key]) {
          fields[key] = field[2] ?? field[4];
          continue;
        }
      } else if (!fields.reporter && /^(watcher|specialist|sage|acolyte|lane|Envoy)\b/u.test(part)) {
        const owner = /^watcher.*" \(([^()]+)\)$/u.exec(part);
        if (owner) fields.owner = owner[1];
        const label = owner ? part.slice(0, -owner[1].length - 3) : part;
        fields.reporter = label[0].toUpperCase() + label.slice(1);
        continue;
      }
      extra.push(part);
    }
  }
  return { fields, extra };
}
