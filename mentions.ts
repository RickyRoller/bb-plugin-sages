// @-mentions of sages and acolytes in any composer. The picker lists each
// lead sage followed by its open acolytes, which name their lead. A mention
// tells the agent which sage the user means and how to reach it.

export interface MentionableSage {
  id: string;
  name: string;
  topic: string;
  parentId: string | null;
  archivedAt: string | null;
}

const MAX_ITEMS = 50;

export function mentionItems(sages: readonly MentionableSage[], query: string) {
  const needle = query.trim().toLowerCase();
  const open = sages.filter((sage) => sage.archivedAt === null);
  const byId = new Map(open.map((sage) => [sage.id, sage]));
  const matches = (sage: MentionableSage) =>
    !needle ||
    sage.name.toLowerCase().includes(needle) ||
    sage.topic.toLowerCase().includes(needle);
  const items = [];
  for (const lead of open.filter((sage) => sage.parentId === null)) {
    const acolytes = open.filter((sage) => sage.parentId === lead.id);
    // A lead that matches brings its acolytes along.
    const leadMatches = matches(lead);
    if (leadMatches)
      items.push({
        id: lead.id,
        title: lead.name,
        ...(lead.topic ? { subtitle: lead.topic } : {}),
        icon: "sages/sage",
      });
    for (const acolyte of acolytes)
      if (leadMatches || matches(acolyte))
        items.push({
          id: acolyte.id,
          title: acolyte.name,
          subtitle: [`Acolyte of ${lead.name}`, acolyte.topic]
            .filter(Boolean)
            .join(" · "),
          icon: "GitBranch",
        });
  }
  // An acolyte whose lead is gone still shows, without a lead to name.
  for (const orphan of open)
    if (orphan.parentId !== null && !byId.has(orphan.parentId) && matches(orphan))
      items.push({
        id: orphan.id,
        title: orphan.name,
        ...(orphan.topic ? { subtitle: orphan.topic } : {}),
        icon: "GitBranch",
      });
  return items.slice(0, MAX_ITEMS);
}

export function mentionContext(
  sage: MentionableSage,
  lead: MentionableSage | undefined,
): string {
  const who = lead
    ? `the acolyte sage "${sage.name}" (id ${sage.id}), which works under the lead sage "${lead.name}" (id ${lead.id})`
    : `the sage "${sage.name}" (id ${sage.id})`;
  return [
    `The user mentioned ${who}.`,
    sage.topic ? `Its topic: ${sage.topic}` : "",
    `A sage is a lasting chat with its own memory. To ask it something or pass it information, write the message to a file (a quoted heredoc, \`<<'EOF'\`, keeps the shell from expanding it) and run \`bb sages send ${sage.id} --message-file <path>\`; stdin (\`-\`) does not work. It answers in its own chat, not here. \`bb sages show ${sage.id}\` shows its instructions.`,
  ]
    .filter(Boolean)
    .join("\n");
}

// @-mentions of open Envoys, matched by current title, issue key or lane name.

export interface MentionableEnvoy {
  id: string;
  name: string;
  lifecycle: "creating" | "active" | "parked" | "completed" | "cancelled";
  issue: { key: string; url: string } | null;
  threadId: string | null;
  chatId: string | null;
  prs: readonly { url: string }[];
  lanes: readonly {
    name: string;
    threadId: string | null;
    prs: readonly { url: string }[];
    replacedBy: string | null;
  }[];
  createdAt: string;
}

const OPEN_LIFECYCLES: readonly MentionableEnvoy["lifecycle"][] = ["creating", "active", "parked"];

const liveLanes = (envoy: MentionableEnvoy) => envoy.lanes.filter((lane) => lane.replacedBy === null);

function laneSummary(names: readonly string[]): string {
  if (names.length <= 2) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
}

export function envoyMentionItems(envoys: readonly MentionableEnvoy[], query: string) {
  const needle = query.trim().toLowerCase();
  const matches = (envoy: MentionableEnvoy) =>
    !needle ||
    envoy.name.toLowerCase().includes(needle) ||
    (envoy.issue?.key.toLowerCase().includes(needle) ?? false) ||
    liveLanes(envoy).some((lane) => lane.name.toLowerCase().includes(needle));
  return envoys
    .filter((envoy) => OPEN_LIFECYCLES.includes(envoy.lifecycle) && matches(envoy))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_ITEMS)
    .map((envoy) => {
      const parts = [
        envoy.lifecycle === "parked" ? "Parked" : envoy.lifecycle === "creating" ? "Creating" : "",
        envoy.issue ? `[${envoy.issue.key}]` : "",
        laneSummary(liveLanes(envoy).map((lane) => lane.name)),
      ].filter(Boolean);
      return {
        id: envoy.id,
        title: envoy.name,
        subtitle: parts.length ? parts.join(" · ") : "Envoy",
        icon: "sages/envoy",
      };
    });
}

export function envoyMentionContext(envoy: MentionableEnvoy): string {
  const prs = (list: readonly { url: string }[]) => list.map((pr) => pr.url).join(", ");
  const lines = [
    `The user mentioned the Envoy "${envoy.name}" (id ${envoy.id}, ${envoy.lifecycle}).`,
    envoy.issue ? `Issue: ${envoy.issue.key} (${envoy.issue.url})` : "",
  ];
  if (envoy.chatId) {
    const lanes = liveLanes(envoy);
    if (lanes.length) {
      lines.push("Lanes:");
      for (const lane of lanes)
        lines.push(
          `- ${lane.name}${lane.threadId ? ` @thread:${lane.threadId}` : ""}${lane.prs.length ? ` (PRs: ${prs(lane.prs)})` : ""}`,
        );
    }
    if (envoy.prs.length) lines.push(`PRs: ${prs(envoy.prs)}`);
    lines.push(
      `Inspect it with \`bb sages envoy show ${envoy.id}\`. Send it a message as a new turn with \`bb sages envoy tell ${envoy.id} "<message>"\`.`,
    );
  } else if (envoy.threadId) {
    lines.push(`Its thread: @thread:${envoy.threadId}`);
    if (envoy.prs.length) lines.push(`PRs: ${prs(envoy.prs)}`);
    lines.push(
      `Inspect it with \`bb sages envoy show ${envoy.id}\`. Send it a message with \`bb thread tell ${envoy.threadId}\`.`,
    );
  } else {
    lines.push(`It has no thread yet; inspect it with \`bb sages envoy show ${envoy.id}\`.`);
  }
  return lines.filter(Boolean).join("\n");
}
