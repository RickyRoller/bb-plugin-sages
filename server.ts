// bb-plugin-sages — backend entry.
//
// A sage is a tuned chat bound to a topic or project. Its chat never ends:
// every message is logged in the plugin's database and compressed into a tree
// of summaries (optchat.ts), and each user message runs as one turn in a
// fresh, hidden bb thread whose first input is the view of that tree. This
// file owns the sage records, the turns, the logging of what a turn's thread
// does, the zoom/date tools, the compaction model call, and the CLI.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Chat, MIGRATIONS, type Kind, type Summarize } from "./optchat";
import {
  briefingToolInputSchema,
  briefingWithHistorySchema,
} from "./briefing-contract.ts";
import {
  BRIEFING_MIGRATIONS,
  BriefingStore,
  formatBriefingReceipt,
} from "./briefings.ts";
import { BRIEFING_MEDIA_ROUTE, BriefingMediaStore } from "./briefing-media.ts";
import {
  ENVOY_USAGE,
  LANE_MESSAGE_TOOL,
  LANE_TOOL,
  REPORT_TOOL,
  registerEnvoys,
  type EnvoyChat,
  type EnvoyConfig,
} from "./envoys.ts";
import { issueText, type Envoy } from "./envoy-contract.ts";
import { nudgeSidebar, registerSidebarSection } from "./sidebar-section.ts";
import {
  envoyMentionContext,
  envoyMentionItems,
  mentionContext,
  mentionItems,
} from "./mentions.ts";
import { MissingCli, runDirect, type ModelChoice } from "./harness.ts";
import {
  FEEDBACK_DESCRIPTION,
  FEEDBACK_INSTRUCTIONS,
  FEEDBACK_TOOL,
  feedbackParameters,
  feedbackTarget,
  formatFeedback,
  type FeedbackCaller,
} from "./feedback.ts";
import {
  SYSTEM_ISSUE_DESCRIPTION,
  SYSTEM_ISSUE_INSTRUCTIONS,
  SYSTEM_ISSUE_TOOL,
  formatSystemIssue,
  formatSystemIssueNotice,
  systemIssueParameters,
  systemIssueTarget,
  type SystemIssueCaller,
} from "./system-issue.ts";
import {
  DEFAULT_PALETTE_COLORS,
  paletteColorsSchema,
  paletteIdSchema,
} from "./palette.ts";
import {
  WATCH_DESCRIPTION,
  WATCH_INSTRUCTIONS,
  WATCH_NOTES_MAX_CHARS,
  WATCH_TOOL,
  WATCHER_SYSTEM_PROMPT,
  ackWatchedThread,
  buildWatcherPrompt,
  createThreadWatchState,
  defaultWatchScope,
  extractLatestEventSeq,
  ingestThreadEvents,
  parseWatcherVerdict,
  resolveWatchScope,
  sageWatchSchema,
  shouldEvaluateThread,
  shouldWatchRole,
  verdictToSystemIssue,
  watchScopeSchema,
  watchToolParameters,
  type RawThreadEvent,
  type SageWatch,
  type ThreadWatchState,
  type WatchScope,
} from "./watcher.ts";
import {
  COMPACTION_PROMPT,
  HANDOFF_PROMPT,
  ACOLYTE_PROMPT,
  ACOLYTE_SUMMARY_PROMPT,
  BRIEFING_PROMPT,
  ENVOY_PROMPT,
  TURN_PROMPT,
} from "./prompts";

const sageSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** One line on what the sage is for; shown in lists. */
  topic: z.string(),
  /** Standing instructions given to the sage's agent. */
  instructions: z.string(),
  /** Standing instructions for Envoys this sage starts; replace the global ones. */
  envoyInstructions: z.string().default(""),
  /** The project the sage's turns start in by default, if one is assigned. */
  projectId: z.string().nullable().default(null),
  /** The thread of the sage's latest turn. */
  threadId: z.string().nullable().default(null),
  /** Whether that turn is still going. */
  running: z.boolean().default(false),
  /** The id of the user message that turn started with. */
  turnStart: z.number().nullable().default(null),
  /** Why the latest turn failed, if it did. */
  error: z.string().nullable().default(null),
  /** Whether a turn ended since the user last had the sage open. */
  unread: z.boolean().default(false),
  /** Highest chat message index seen by the user; null before first tracked view. */
  lastSeenI: z.number().int().min(0).nullable().default(null),
  /** The latest turn's selections, to seed the next composer. */
  defaults: z.record(z.string(), z.unknown()).nullable().default(null),
  /**
   * For an acolyte: its lead sage, whose chat it reads as memory. An
   * acolyte's topic is its focus within the lead's work.
   */
  parentId: z.string().nullable().default(null),
  /**
   * For an Envoy's chat: the Envoy. Such a sage is listed with the Envoys,
   * not the sages, and coordinates the Envoy's lanes.
   */
  envoyId: z.string().nullable().default(null),
  /** When the acolyte was closed; it is kept, read-only, until reopened. */
  archivedAt: z.string().nullable().default(null),
  /** Hidden from the sidebar thread details list without closing the sage. */
  hidden: z.boolean().default(false),
  /** Whether the acolyte's closing summary is being written. */
  closing: z.boolean().default(false),
  /** A message the user sent that could not be sent, by its request id. */
  unsent: z
    .object({ requestId: z.string(), error: z.string() })
    .nullable()
    .default(null),
  /** Opt-in trajectory watcher for this sage/acolyte and its specialists. */
  watch: sageWatchSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Sage = z.infer<typeof sageSchema>;

const statsSchema = z.object({
  messages: z.number(),
  viewBytes: z.number(),
  pending: z.number(),
  failing: z
    .object({ error: z.string(), failures: z.number(), retryAt: z.string() })
    .nullable(),
});
/** A specialist a sage handed work to: running, or finished in the last moments. */
const specialistRunSchema = z.object({
  threadId: z.string(),
  name: z.string(),
  model: z.string().nullable(),
  title: z.string().nullable().optional(),
  status: z.enum(["running", "done", "failed"]),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  chain: z
    .object({
      step: z.number().int().min(1),
      total: z.number().int().min(2),
      remaining: z.array(z.string()),
    })
    .optional(),
});
export type SpecialistRun = z.infer<typeof specialistRunSchema>;
const listedSageSchema = sageSchema.extend({
  stats: statsSchema,
  specialists: z.array(specialistRunSchema),
});
export type ListedSage = z.infer<typeof listedSageSchema>;

const nameInput = z.string().trim().min(1).max(80);
const topicInput = z.string().trim().max(200);
// bb truncates dynamic thread instructions at 4096 characters; the cap leaves
// room for the name and topic lines that are sent with them.
const instructionsInput = z.string().trim().max(3500);
/** Envoy instructions share bb's 4096-character cap with the Envoy policy. */
const envoyInstructionsInput = z.string().trim().max(2800);

// The composer's NewThreadRequest. bb validates it in full at spawn; this
// checks only what the plugin reads.
const promptPartSchema = z.looseObject({ type: z.string() });
const turnRequestSchema = z.looseObject({
  projectId: z.string(),
  input: z.array(promptPartSchema).min(1),
});

/**
 * The model that writes summaries, as bb's provider/model picker chose it;
 * null runs them on the model of the sage's own turns.
 */
const summaryModelSchema = z
  .object({
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: z.string().min(1),
    serviceTier: z.string().optional(),
  })
  .nullable();
/** Choices made with bb's own pickers, so they follow what bb has set up. */
const preferencesSchema = z.object({
  summaryModel: summaryModelSchema.default(null),
  /** The model that evaluates watched threads; null falls back to summaryModel, then the sage's own model. */
  watcherModel: summaryModelSchema.default(null),
  /** The model an Envoy's chat runs on unless chosen in the composer; null for bb's default. */
  envoyModel: summaryModelSchema.default(null),
  /** The model Envoy lanes run on; null for the Envoy's own model. */
  laneModel: summaryModelSchema.default(null),
  /** The specialist started when an Envoy's attached PR is ready; "" for none. */
  readyHandoffSpecialist: z.string().default(""),
  /** The sage or acolyte report_feedback files into; null leaves the tool off. */
  feedbackTargetSageId: z.string().nullable().default(null),
  /** Per-project sage or acolyte that report_system_issue actively delivers to. */
  systemIssueTargetsByProject: z
    .record(z.string().min(1), z.string().min(1))
    .default({}),
  /** Envoy badge sources left off sidebar rows: "issue" or a plugin id. */
  hiddenEnvoyBadges: z.array(z.string().max(200)).max(100).default([]),
  /** Standardized color palette for Sages UI elements. */
  colorPalette: paletteIdSchema.default("default"),
  /** Custom semantic accent colors used when colorPalette is "custom". */
  customPalette: paletteColorsSchema.default(DEFAULT_PALETTE_COLORS),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export const rpcContract = defineRpcContract({
  sages_preferences: {
    input: z.null(),
    output: preferencesSchema,
  },
  sages_set_preferences: {
    // No defaults here: a field left out keeps its saved value.
    input: z.object({
      summaryModel: summaryModelSchema.optional(),
      watcherModel: summaryModelSchema.optional(),
      envoyModel: summaryModelSchema.optional(),
      laneModel: summaryModelSchema.optional(),
      readyHandoffSpecialist: z.string().optional(),
      feedbackTargetSageId: z.string().nullable().optional(),
      systemIssueTargetsByProject: z
        .record(z.string().min(1), z.string().min(1))
        .optional(),
      hiddenEnvoyBadges: z.array(z.string().max(200)).max(100).optional(),
      colorPalette: paletteIdSchema.optional(),
      customPalette: paletteColorsSchema.optional(),
    }),
    output: preferencesSchema,
  },
  sages_projects: {
    input: z.null(),
    output: z.object({
      projects: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
        }),
      ),
    }),
  },
  sages_list: {
    input: z.null(),
    output: z.object({ sages: z.array(listedSageSchema) }),
  },
  sages_create: {
    input: z.object({
      name: nameInput,
      /** Creates it as an acolyte of this sage. */
      parentId: z.string().nullable().default(null),
      topic: topicInput.default(""),
      instructions: instructionsInput.default(""),
      projectId: z.string().nullable().default(null),
    }),
    output: sageSchema,
  },
  sages_update: {
    input: z.object({
      id: z.string(),
      /** Makes the sage an acolyte of this sage, or with null, its own lead. */
      parentId: z.string().nullable().optional(),
      name: nameInput.optional(),
      topic: topicInput.optional(),
      instructions: instructionsInput.optional(),
      envoyInstructions: envoyInstructionsInput.optional(),
      projectId: z.string().nullable().optional(),
      hidden: z.boolean().optional(),
    }),
    output: sageSchema,
  },
  sages_watch: {
    input: z.object({
      id: z.string(),
      active: z.boolean(),
      persistent: z.boolean().optional(),
      notes: z.string().trim().max(WATCH_NOTES_MAX_CHARS).optional(),
      scope: watchScopeSchema.optional(),
    }),
    output: sageSchema,
  },
  /** Deletes the sage and its whole chat. */
  sages_remove: {
    input: z.object({ id: z.string() }),
    output: z.object({ removed: z.boolean() }),
  },
  /**
   * Sends one user message: a fresh turn, or into the running one. Answers
   * within a few seconds even when starting the turn takes longer; the turn
   * then starts in the background, and a failure lands in `unsent`. A
   * request id already sent is not sent again, so a client may retry.
   */
  sages_send: {
    input: z.object({
      id: z.string(),
      request: turnRequestSchema,
      requestId: z.string().min(1).max(100).optional(),
    }),
    output: z.object({ sage: sageSchema, pending: z.boolean() }),
  },
  /** Puts sages in this order; ids left out keep their place after these. */
  sages_reorder: {
    input: z.object({ ids: z.array(z.string()).max(1000) }),
    output: z.object({ ids: z.array(z.string()) }),
  },
  /** The user has the sage open: its last turn is read. */
  sages_seen: {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Stops the running turn. */
  sages_stop: {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  /** The user's and the sage's messages before `before`, oldest first. */
  sages_history: {
    input: z.object({
      id: z.string(),
      before: z.number().int().nullable(),
      limit: z.number().int().min(1).max(200),
    }),
    output: z.object({
      messages: z.array(
        z.object({
          i: z.number(),
          kind: z.enum(["user", "sage", "tool", "echo", "work", "acolyte"]),
          text: z.string(),
          date: z.string(),
        }),
      ),
    }),
  },
  /** The sage's structured briefings, ordered by latest transcript position. */
  sages_briefings: {
    input: z.object({ id: z.string() }),
    output: z.object({ briefings: z.array(briefingWithHistorySchema) }),
  },
  /** Opens an acolyte of a sage from the UI, empty, for the user to start. */
  sages_open_acolyte: {
    input: z.object({ id: z.string(), name: nameInput, focus: topicInput }),
    output: sageSchema,
  },
  /**
   * Closes an acolyte: archived as is, or after a summary of it is sent to
   * its sage's main chat.
   */
  sages_close_acolyte: {
    input: z.object({ id: z.string(), summary: z.boolean() }),
    output: sageSchema,
  },
  sages_reopen_acolyte: {
    input: z.object({ id: z.string() }),
    output: sageSchema,
  },
});

/** How long a send waits for the chat's summaries before going without. */
const SETTLE_WAIT_MS = 15_000;
/**
 * How long sages_send waits for the turn before answering. Kept well under
 * the time a remote connection gives a request, so a slow start never looks
 * like a failure to the client.
 */
const SEND_ANSWER_MS = 4_000;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Realtime channel app.tsx listens on. */
const SAGES_CHANGED = "sages-changed";
const PREFERENCES_CHANGED = "preferences-changed";
const ZOOM_TOOL = "sage_zoom";
const DATE_TOOL = "sage_date";
const HANDOFF_TOOL = "sage_handoff";
const ACOLYTE_TOOL = "sage_acolyte";
const MESSAGE_TOOL = "sage_message_acolyte";
const ENVOY_TOOL = "sage_envoy";
const BRIEFING_TOOL = "sage_briefing";

/** A specialist, as the Specialists plugin lists it. */
const specialistSchema = z.looseObject({
  name: z.string(),
  description: z.string(),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  reasoningLevel: z.string().nullable(),
  projectId: z.string().nullable().optional().default(null),
});
type Specialist = z.infer<typeof specialistSchema>;

function specialistsText(specialists: Specialist[] | null): string {
  if (specialists === null) {
    return "Specialists: unavailable right now (the Specialists plugin did not answer).";
  }
  if (specialists.length === 0) return "Specialists: none are set up.";
  return [
    "Specialists you can hand work to with sage_handoff:",
    ...specialists.map(
      (each) =>
        `- ${each.name} [${modelLabel(each) ?? "project default model"}]: ${each.description || "no description"}`,
    ),
  ].join("\n");
}
function modelLabel(
  each: Pick<Specialist, "providerId" | "model" | "reasoningLevel">,
): string | null {
  return each.model === null
    ? null
    : `${each.providerId === null ? "" : `${each.providerId}/`}${each.model}${each.reasoningLevel === null ? "" : ` (${each.reasoningLevel})`}`;
}
/**
 * Formats the model label shown for a running specialist in the Sages popover,
 * applying any per-handoff `reasoningLevel` override (and preserving the
 * existing label on follow-ups so a follow-up doesn't revert to the preset's
 * default reasoning level).
 */
export function formatWorkerModelLabel(
  listed: Pick<Specialist, "providerId" | "model" | "reasoningLevel"> | undefined,
  reasoningLevel: string | undefined,
  existingModel?: string | null,
): string | null {
  if (existingModel !== undefined) return existingModel;
  if (listed === undefined) return null;
  return modelLabel(
    reasoningLevel === undefined ? listed : { ...listed, reasoningLevel },
  );
}
/** bb's cap on one page of thread events. */
const EVENT_PAGE = 100;
/** The thread events a turn is logged from. */
const LOGGED_EVENTS = [
  "client/turn/requested",
  "item/completed",
  "turn/started",
  "turn/completed",
] as const;

function sageInstructions(sage: Sage): string {
  return [
    `# Your sage instructions`,
    `Your name is "${sage.name}".`,
    sage.topic === "" ? null : `Your subject: ${sage.topic}`,
    sage.instructions === "" ? null : `\n${sage.instructions}`,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** A prompt input as the chat logs it: the words, and a mark per attachment. */
function inputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .map((part: Record<string, unknown>) => {
      if (part.visibility === "agent-only") return null;
      if (part.type === "text") return String(part.text ?? "");
      return `[${String(part.type)}${typeof part.path === "string" ? `: ${part.path}` : ""}]`;
    })
    .filter((text) => text !== null && text !== "")
    .join("\n");
}

/** A completed timeline item as a tool call and its result. */
function toolTexts(item: Record<string, unknown>): {
  tool: string;
  echo: string | null;
} {
  const {
    type,
    tool,
    id: _id,
    status: _status,
    presentation: _presentation,
    approvalStatus: _approvalStatus,
    result,
    aggregatedOutput,
    output,
    ...input
  } = item;
  const out = result ?? aggregatedOutput ?? output ?? null;
  return {
    tool: `${String(type === "toolCall" ? tool : type)} ${JSON.stringify(input.arguments ?? input)}`,
    echo:
      out === null ? null : typeof out === "string" ? out : JSON.stringify(out),
  };
}

/** The head of an acolyte's marker in its sage's main chat. */
const acolyteHead = (
  acolyte: Sage,
  event: "opened" | "closed" | "archived" | "reopened" | "joined" | "left",
) => `[acolyte ${acolyte.id}] ${event}: ${acolyte.name}`;

/** The main chat's view as an acolyte's turn sees it, apart from its own. */
const mainView = (view: string) =>
  view.replace(/^<chat>/u, "<main>").replace(/<\/chat>$/u, "</main>");

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    envoyPreparedProjects: {
      type: "string",
      label: "Envoy prepared projects",
      description:
        "Comma-separated project IDs whose base checkout is prepared before each new Envoy: fast-forward origin's default branch, then run the Envoy install command. Requires a clean source; other projects keep native BB setup.",
      default: "",
    },
    envoyInstallCommand: {
      type: "string",
      label: "Envoy install command",
      description:
        "Shell command that installs dependencies in a prepared base checkout (for example npm ci, or bun install --frozen-lockfile). Envoys are asked to run it in their new worktree too. Leave empty to skip installing.",
      default: "",
    },
    envoyPermissionMode: {
      type: "select",
      label: "Envoy permission level",
      description:
        "The permission level a new Envoy starts in, unless you pick one explicitly in the New Envoy composer. Full Access runs without a sandbox, so installs and builds can use shared caches.",
      options: ["full", "auto", "accept-edits"],
      experimental_optionLabels: {
        full: "Full Access",
        auto: "Auto",
        "accept-edits": "Accept Edits",
      },
      default: "full",
    },
    envoyInstructions: {
      type: "string",
      experimental_multiline: true,
      label: "Envoy instructions",
      description:
        "Standing instructions added to every Envoy's prompt, up to 2800 characters. A sage's own Envoy instructions (bb sages edit --envoy-instructions) replace these for Envoys it starts.",
      default: "",
    },
    envoyIssueHosts: {
      type: "string",
      label: "Envoy issue hosts",
      description:
        "Comma-separated hostnames allowed for Envoy issue links (for example linear.app or yourteam.atlassian.net). Leave empty to accept any https link.",
      default: "",
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS, ...BRIEFING_MIGRATIONS]);
  const briefings = new BriefingStore(db);
  const briefingMedia = new BriefingMediaStore(() =>
    bb.storage.experimental_directory(),
  );
  bb.http.route("GET", BRIEFING_MEDIA_ROUTE, (context) =>
    briefingMedia.serve(context.req.raw),
  );
  bb.http.route("HEAD", BRIEFING_MEDIA_ROUTE, (context) =>
    briefingMedia.serve(context.req.raw),
  );
  /** Briefing ids emitted during an active turn, to advance updatedI when the turn logs its end. */
  const turnBriefings = new Map<string, string[]>();
  const list = (value: string) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  let preferences = preferencesSchema
    .catch(preferencesSchema.parse({}))
    .parse((await bb.storage.kv.get("preferences")) ?? {});
  const envoys = await registerEnvoys(bb, async () => {
    const values = await settings.get();
    return {
      preparedProjects: list(values.envoyPreparedProjects),
      installCommand: values.envoyInstallCommand.trim(),
      handoffSpecialist: preferences.readyHandoffSpecialist,
      issueHosts: list(values.envoyIssueHosts.toLowerCase()),
      permissionMode: values.envoyPermissionMode as EnvoyConfig["permissionMode"],
      instructions: values.envoyInstructions.trim().slice(0, 2800),
      sageInstructions: (sageId) => {
        // An acolyte's Envoys follow its lead's instructions unless it has its own.
        const sage = sages.find((each) => each.id === sageId);
        if (!sage) return "";
        if (sage.envoyInstructions) return sage.envoyInstructions;
        const lead = sages.find((each) => each.id === sage.parentId);
        return lead?.envoyInstructions ?? "";
      },
      hasSage: (sageId) => sages.some((each) => each.id === sageId),
      model: preferences.envoyModel,
      laneModel: preferences.laneModel,
    };
  }, (envoy, outcome, text) => reportEnvoy(envoy, outcome, text), {
    open: (envoy, launch, onFirstThread) => openEnvoyChat(envoy, launch, onFirstThread),
    deliver: (chatId, notice, report, start) => {
      serial(chatId, async () => {
        if (!start) {
          chatOf(chatId).append("work", report);
          publish();
          return;
        }
        try {
          await deliver(chatId, null, notice, report);
        } catch (cause) {
          // Undelivered, it still joins the chat for the next turn.
          chatOf(chatId).append("work", report);
          throw cause;
        }
      }).catch((cause) =>
        bb.log.warn(`could not bring a message to an Envoy's chat: ${errorText(cause)}`),
      );
    },
    stop: async (chatId) => {
      const sage = sages.find((each) => each.id === chatId);
      if (sage?.running && sage.threadId !== null)
        await bb.sdk.threads.stop({ threadId: sage.threadId });
    },
    lastReply: (chatId) =>
      chatOf(chatId)
        .history(null, 200)
        .reverse()
        .find((message) => message.kind === "sage")?.text ?? null,
    envoyOfTurn: async (threadId) => (await sageOfTurn(threadId)).envoyId,
    userTurn: (threadId) => userTurnThreads.has(threadId),
    rename: (chatId, name) => {
      if (sages.some((each) => each.id === chatId))
        updateSage(chatId, { name }).catch(() => {});
    },
    firstThread: async (chatId) => {
      let first: { id: string; createdAt: number } | null = null;
      for (const archived of [false, true]) {
        for (let offset = 0; ; offset += 100) {
          const threads = await bb.sdk.threads.list({
            originPluginId: "sages",
            includeHidden: true,
            archived,
            limit: 100,
            offset,
          });
          if (!threads.length) break;
          const batch = await bb.sdk.threads.experimental_listPluginMetadata({
            threadIds: threads.map((t) => t.id),
          });
          const ours = new Set(
            batch.threads
              .filter(({ metadata }) => metadata.sageId === chatId)
              .map(({ threadId }) => threadId),
          );
          for (const thread of threads)
            if (ours.has(thread.id) && (!first || thread.createdAt < first.createdAt))
              first = thread;
          if (threads.length < 100) break;
        }
      }
      return first?.id ?? null;
    },
  } satisfies EnvoyChat);
  /** Turn threads the user started or joined, so an Envoy's chat knows not to report to its sage. */
  const userTurnThreads = new Set<string>();

  // bb.agents.configure is synchronous, so sages are served from memory and
  // written through to storage. Parse per element so one invalid record can
  // never wipe the rest of the list or be silently dropped on write.
  const stored = parseStoredSages(await bb.storage.kv.get("sages"), bb.log);
  let sages = stored.sages;
  const skippedStoredSages = stored.skippedRaw;
  const corruptedStoredSages = stored.corruptedRoot;

  // Compactions land in bursts; one refetch signal per burst is enough.
  let publishTimer: NodeJS.Timeout | null = null;
  function publish(): void {
    publishTimer ??= setTimeout(() => {
      publishTimer = null;
      bb.realtime.publish(SAGES_CHANGED, { count: sages.length });
    }, 300);
  }
  /** What the sidebar's Sages section shows, to tell when it needs news. */
  const sidebarView = (list: Sage[]) =>
    JSON.stringify(
      list.map(
        ({ id, name, parentId, archivedAt, hidden, running, unread, error }) => [
          id,
          name,
          parentId,
          archivedAt,
          hidden,
          running,
          unread,
          error !== null,
        ],
      ),
    );
  async function writeSages(next: Sage[]): Promise<void> {
    if (corruptedStoredSages) {
      throw new Error(
        "Refusing to overwrite corrupted sages KV store; inspect plugin_kv before modifying sages.",
      );
    }
    const validated = z.array(sageSchema).parse(next);
    const shown = sidebarView(sages);
    const toPersist: unknown[] =
      skippedStoredSages.length > 0
        ? [...validated, ...skippedStoredSages]
        : validated;
    await bb.storage.kv.set("sages", toPersist);
    sages = validated;
    publish();
    if (sidebarView(validated) !== shown) nudgeSidebar(bb);
  }
  function findSage(id: string): Sage {
    const sage = sages.find((candidate) => candidate.id === id);
    if (sage === undefined) throw new Error(`No sage with id ${id}`);
    return sage;
  }
  async function updateSage(id: string, patch: Partial<Sage>): Promise<Sage> {
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    const sage: Sage = {
      ...findSage(id),
      ...defined,
      updatedAt: new Date().toISOString(),
    };
    await writeSages(
      sages.map((candidate) => (candidate.id === id ? sage : candidate)),
    );
    return sage;
  }
  /** Creates a sage, as an acolyte of its lead if one is given. */
  async function createUnder({
    parentId,
    ...fields
  }: Pick<
    Sage,
    "name" | "topic" | "instructions" | "projectId" | "parentId"
  >): Promise<Sage> {
    if (parentId !== null) findSage(parentId);
    const sage = await createSage(fields);
    if (parentId === null) return sage;
    try {
      await moveSage(sage.id, parentId);
    } catch (cause) {
      await removeSage(sage.id);
      throw cause;
    }
    return findSage(sage.id);
  }
  async function createSage(
    fields: Pick<Sage, "name" | "topic" | "instructions" | "projectId">,
  ): Promise<Sage> {
    const now = new Date().toISOString();
    const sage = sageSchema.parse({
      id: randomUUID().slice(0, 8),
      ...fields,
      createdAt: now,
      updatedAt: now,
    });
    await writeSages([...sages, sage]);
    return sage;
  }

  /**
   * An Envoy's chat: a sage record listed with the Envoys. Its turns run in
   * the personal workspace, on the composer's explicit model, else the Envoy
   * model setting, else its sage's; the first one works on the directive.
   */
  async function openEnvoyChat(
    envoy: Envoy,
    launch: { request: { input: readonly unknown[] } },
    onFirstThread?: (threadId: string) => void,
  ): Promise<string> {
    const existing = sages.find((each) => each.envoyId === envoy.id);
    if (existing) return existing.id;
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find((each) => each.kind === "personal");
    if (personal === undefined) throw new Error("bb has no personal project for the Envoy's chat");
    const request = launch.request as unknown as Record<string, unknown>;
    const sources = (request.executionInputSources ?? {}) as Record<string, string>;
    const pick = (from: Record<string, unknown> | null | undefined) =>
      from && typeof from.providerId === "string" && typeof from.model === "string"
        ? {
            providerId: from.providerId,
            model: from.model,
            reasoningLevel: typeof from.reasoningLevel === "string" ? from.reasoningLevel : "medium",
            ...(typeof from.serviceTier === "string" ? { serviceTier: from.serviceTier } : {}),
          }
        : null;
    const lead = sages.find((each) => each.id === envoy.reportTo?.sageId);
    const model =
      (sources.model === "explicit" ? pick(request) : null) ??
      preferences.envoyModel ??
      pick(request) ??
      pick(lead?.defaults) ??
      pick(sages.find((each) => pick(each.defaults) !== null)?.defaults);
    const now = new Date().toISOString();
    const sage = sageSchema.parse({
      id: randomUUID().slice(0, 8),
      name: envoy.name,
      topic: "Envoy",
      instructions: "",
      envoyId: envoy.id,
      defaults: {
        projectId: personal.id,
        environment: { type: "host", workspace: { type: "personal" } },
        ...(model ?? {}),
        permissionMode: "full",
        executionInputSources: {
          ...(model ? { providerId: "explicit", model: "explicit", reasoningLevel: "explicit" } : {}),
          permissionMode: "explicit",
        },
      },
      createdAt: now,
      updatedAt: now,
    });
    await writeSages([...sages, sage]);
    const input = [
      ...(envoy.issue
        ? [{ type: "text", text: issueText(envoy.issue), mentions: [] }]
        : []),
      ...(launch.request.input as readonly Record<string, unknown>[]),
    ];
    serial(sage.id, async () => {
      const started = await send(
        sage.id,
        turnRequestSchema.parse({ ...sage.defaults, input }),
        envoy.reportTo
          ? { kind: "work", log: `[sage ${envoy.reportTo.name}] task:\n${envoy.directive}` }
          : undefined,
      );
      if (started.threadId) onFirstThread?.(started.threadId);
    }).catch((cause) =>
      updateSage(sage.id, { error: `The first turn did not start: ${errorText(cause)}` }).catch(() => {}),
    );
    return sage.id;
  }

  // --- Compaction calls: a hidden bb thread on the chosen model. ---

  /** Metadata that marks a summary thread, so it gets no sage tools. */
  const SUMMARY_THREAD = "sagesSummary";

  /**
   * One tool-less call on the summary model: straight to its provider's CLI
   * when it has a print mode, else in a hidden bb thread.
   */
  async function runModel(
    sageId: string,
    system: string,
    prompt: string,
    signal: AbortSignal,
    choiceOverride?: (ModelChoice & { serviceTier?: string }) | null,
  ): Promise<string> {
    const choice = choiceOverride ?? preferences.summaryModel ?? turnModel(sageId);
    try {
      const answer = await runDirect(choice, system, prompt, signal);
      if (answer !== null) return answer;
    } catch (error) {
      if (!(error instanceof MissingCli)) throw error;
      bb.log.warn(`${errorText(error)}; summarizing in a bb thread instead`);
    }
    return runInThread(sageId, choice, system, prompt, signal);
  }

  /**
   * The model the sage's turns run on, its lead's for an acolyte that has
   * none: known to work, unlike bb's defaults, which may name no model.
   */
  function turnModel(sageId: string): ModelChoice & { serviceTier?: string } {
    const sage = findSage(sageId);
    const defaults =
      sage.defaults ??
      (sage.parentId === null ? null : findSage(sage.parentId).defaults);
    const { providerId, model, reasoningLevel, serviceTier } = (defaults ??
      {}) as Record<string, unknown>;
    if (typeof providerId !== "string" || typeof model !== "string") {
      throw new Error(
        `${sage.name} has no turn yet: choose a summary model in Sages settings`,
      );
    }
    return {
      providerId,
      model,
      reasoningLevel:
        typeof reasoningLevel === "string" ? reasoningLevel : "medium",
      ...(typeof serviceTier === "string" ? { serviceTier } : {}),
    };
  }

  /**
   * The same call in a hidden thread that reuses the sage's workspace and is
   * deleted after, so any bb provider can run it.
   */
  async function runInThread(
    sageId: string,
    choice: ModelChoice & { serviceTier?: string },
    system: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string> {
    const sage = findSage(sageId);
    const source =
      sage.threadId ??
      (sage.parentId === null ? null : findSage(sage.parentId).threadId);
    if (source === null) throw new Error(`${sage.name} has no turn yet`);
    const turn = await bb.sdk.threads.get({ threadId: source });
    if (!turn.environmentId)
      throw new Error(`${sage.name}'s workspace is not ready`);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    const thread = await bb.sdk.threads.spawn({
      projectId: turn.projectId,
      environment: { type: "reuse", environmentId: turn.environmentId },
      // Always a named model: bb's defaults may have none.
      ...choice,
      permissionMode: "accept-edits",
      visibility: "hidden",
      title: `${sage.name} memory`,
      pluginMetadata: { [SUMMARY_THREAD]: true },
      input: [
        { type: "text", text: system, visibility: "agent-only", mentions: [] },
        { type: "text", text: prompt, mentions: [] },
      ],
    } as unknown as Parameters<typeof bb.sdk.threads.spawn>[0]);
    liveSummaryThreads.add(thread.id);
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        deadline.throwIfAborted();
        const { status } = await bb.sdk.threads.get({ threadId: thread.id });
        if (status === "error") throw new Error("The summary thread failed");
        if (status === "idle") break;
      }
      const { output } = await bb.sdk.threads.output({ threadId: thread.id });
      return output ?? "";
    } finally {
      liveSummaryThreads.delete(thread.id);
      deleteSummaryThread(thread.id);
    }
  }
  /** This run's summary threads still at work, which a sweep leaves alone. */
  const liveSummaryThreads = new Set<string>();
  function deleteSummaryThread(threadId: string): void {
    bb.sdk.threads
      .delete({ threadId, childThreadsConfirmed: true })
      .catch((error) =>
        bb.log.warn(`could not delete summary thread ${threadId}: ${errorText(error)}`),
      );
  }
  /**
   * Summary threads left by an earlier run, cut off by a reload or a failed
   * delete: any not at work in this run.
   */
  async function sweepSummaryThreads(): Promise<void> {
    const found: string[] = [];
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const threads = await bb.sdk.threads.list({
          originPluginId: "sages",
          includeHidden: true,
          archived,
          limit: 100,
          offset,
        });
        if (!threads.length) break;
        const batch = await bb.sdk.threads.experimental_listPluginMetadata({
          threadIds: threads.map((t) => t.id),
        });
        for (const { threadId, metadata } of batch.threads) {
          if (
            metadata[SUMMARY_THREAD] === true &&
            !liveSummaryThreads.has(threadId)
          )
            found.push(threadId);
        }
        if (threads.length < 100) break;
      }
    }
    found.forEach(deleteSummaryThread);
    if (found.length > 0)
      bb.log.info(`deleting ${found.length} left-over summary threads`);
  }
  sweepSummaryThreads().catch((error) =>
    bb.log.warn(`could not sweep summary threads: ${errorText(error)}`),
  );
  const summarize =
    (sageId: string): Summarize =>
    (conversation, signal) =>
      // A retry is the same conversation, resent whole in one prompt.
      runModel(
        sageId,
        COMPACTION_PROMPT,
        conversation
          .map((message, index) =>
            index % 2 === 0 ? message : `Your line was:\n${message}`,
          )
          .join("\n\n"),
        signal,
      );

  // --- Chats ---

  const chats = new Map<string, Chat>();
  function chatOf(sageId: string): Chat {
    let chat = chats.get(sageId);
    if (chat === undefined) {
      chat = new Chat(db, sageId, summarize(sageId), (error) => {
        // An abort is a reload or shutdown, not a failure.
        if (
          error !== undefined &&
          !(error instanceof Error && error.name === "AbortError")
        ) {
          bb.log.warn(`compaction failed: ${errorText(error)}`);
        }
        publish();
      });
      chats.set(sageId, chat);
    }
    return chat;
  }
  /**
   * Deletes the sage and its chat, and its acolytes; their turn threads stay
   * in bb, archived.
   */
  async function removeSage(id: string): Promise<boolean> {
    if (!sages.some((sage) => sage.id === id)) return false;
    for (const acolyte of sages.filter((sage) => sage.parentId === id)) {
      await removeSage(acolyte.id);
    }
    const { threadId } = findSage(id);
    if (threadId !== null) bb.sdk.threads.archive({ threadId }).catch(() => {});
    clearWatchStatesForSage(id);
    chatOf(id).destroy();
    chats.delete(id);
    briefings.deleteForSage(id);
    await briefingMedia.deleteForSage(id);
    turnBriefings.delete(id);
    await bb.storage.kv.delete(`cursor:${id}`);
    await writeSages(sages.filter((sage) => sage.id !== id));
    nudgeSidebar(bb);
    return true;
  }

  function advanceTurnBriefings(sageId: string, lastId: number | undefined): void {
    if (lastId === undefined) return;
    for (const briefingId of turnBriefings.get(sageId) ?? []) {
      briefings.advanceTo(sageId, briefingId, lastId);
    }
  }

  /** Request ids of the user's messages, sent or being sent. */
  const requests = new Set<string>();

  // One writer per chat: a sage's sends and its thread's events are handled
  // one at a time, in order.
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(sageId: string, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(sageId) ?? Promise.resolve()).then(work, work);
    queues.set(
      sageId,
      next.catch(() => {}),
    );
    return next;
  }

  // --- Turns ---

  interface Cursor {
    threadId: string;
    /** The last event of the thread that was logged. */
    seq: number;
  }

  /** Logs what the sage's thread did since the last call. */
  async function drain(sageId: string): Promise<void> {
    const sage = findSage(sageId);
    const cursor = await bb.storage.kv.get<Cursor>(`cursor:${sageId}`);
    if (cursor == null || cursor.threadId !== sage.threadId) return;
    const chat = chatOf(sageId);
    let running = sage.running;
    for (;;) {
      const events = await bb.sdk.threads.events.list({
        threadId: cursor.threadId,
        afterSeq: String(cursor.seq),
        limit: String(EVENT_PAGE),
        types: [...LOGGED_EVENTS],
      });
      for (const event of events) {
        const date = new Date(event.createdAt).toISOString();
        const data = event.data as Record<string, unknown>;
        const item = (data.item ?? {}) as Record<string, unknown>;
        if (event.type === "turn/started") running = true;
        else if (event.type === "turn/completed") running = false;
        else if (event.type === "client/turn/requested") {
          // The spawn's own message is logged by send(); these are the
          // messages the user sends while the sage works.
          if (data.source !== "spawn") {
            const text = inputText(data.input);
            // bb heads a message sent on another thread's behalf with this.
            const notice = text.replace(
              /^\[bb message from thread:\S+\]\s*/u,
              "",
            );
            const report = reports.get(notice)?.shift();
            if (report === undefined) chat.append("user", text, date);
            else chat.append(report.kind, report.text, date);
          }
        } else if (item.type === "agentMessage") {
          const ids = chat.append("sage", String(item.text ?? ""), date);
          advanceTurnBriefings(sageId, ids[ids.length - 1]);
        } else if (item.type !== "reasoning") {
          // Thoughts are shown but never logged.
          const { tool, echo } = toolTexts(item);
          chat.append("tool", tool, date);
          if (echo !== null) chat.append("echo", echo, date);
        }
        cursor.seq = event.seq;
      }
      if (events.length < EVENT_PAGE) break;
    }
    await bb.storage.kv.set(`cursor:${sageId}`, cursor);
    if (!running) turnBriefings.delete(sageId);
    if (running !== sage.running) await updateSage(sageId, { running });
  }

  async function send(
    sageId: string,
    request: z.infer<typeof turnRequestSchema>,
    /** For a turn that starts with a specialist's report. */
    from?: { kind: Kind; log: string },
  ): Promise<Sage> {
    let sage = findSage(sageId);
    if (sage.archivedAt !== null) {
      throw new Error(`The acolyte "${sage.name}" is closed; reopen it first`);
    }
    if (sage.running && sage.threadId !== null) {
      // The flag follows the thread's events; ask the thread before refusing.
      await drain(sageId);
      const thread = await bb.sdk.threads.get({ threadId: sage.threadId });
      if (thread.status === "idle" || thread.status === "error") {
        await updateSage(sageId, { running: false });
      }
      sage = findSage(sageId);
      if (sage.running && from === undefined) {
        // A message sent while the sage works joins the running turn
        // between its steps; its log records it as the user's.
        await bb.sdk.threads.send({
          threadId: sage.threadId!,
          mode: "auto",
          input: request.input,
        } as unknown as Parameters<typeof bb.sdk.threads.send>[0]);
        const total = chatOf(sageId).stats().messages;
        if (total > 0) {
          const latestSeen = Math.max(sage.lastSeenI ?? -1, total - 1);
          if (sage.unread || latestSeen !== sage.lastSeenI) {
            return updateSage(sageId, { unread: false, lastSeenI: latestSeen });
          }
        }
        return sage;
      }
      if (sage.running) {
        throw new Error(`${sage.name} is still working on the last message`);
      }
    }
    const chat = chatOf(sageId);
    // Every message before this one is summarized first, so the view holds
    // no placeholder for work the compactor is about to finish; but a slow
    // or failing compactor never holds a message up for long.
    await Promise.race([chat.settled(), sleep(SETTLE_WAIT_MS)]);
    // The view is rendered before the new message is logged: the message
    // goes whole after it. Per-turn state follows the view, so the view
    // stays a stable prefix from one turn to the next.
    const view = chat.render();
    const thread = await bb.sdk.threads.spawn({
      ...(request as Record<string, unknown>),
      projectId: request.projectId,
      input: [
        ...(await turnContext(sage, view, request.projectId)).map((text) => ({
          type: "text",
          text,
          visibility: "agent-only",
          mentions: [],
        })),
        ...request.input,
      ],
      title: sage.name,
      // Sages always run with full access, whatever the composer sent.
      permissionMode: "full",
      // A turn's thread is plumbing: the sage's page is where the chat lives.
      visibility: "hidden",
      pluginMetadata: { sageId },
    } as unknown as Parameters<typeof bb.sdk.threads.spawn>[0]);
    const [turnStart = null] = chat.append(
      from?.kind ?? "user",
      from?.log ?? inputText(request.input),
    );
    const isUserSend = from === undefined;
    const seenIndex = Math.max(sage.lastSeenI ?? -1, chat.stats().messages - 1);
    await bb.storage.kv.set(`cursor:${sageId}`, {
      threadId: thread.id,
      seq: 0,
    } satisfies Cursor);
    if (sage.threadId !== null) {
      bb.sdk.threads.archive({ threadId: sage.threadId }).catch(() => {});
    }
    const { input: _input, ...selection } = request;
    return updateSage(sageId, {
      threadId: thread.id,
      running: true,
      turnStart,
      error: null,
      unsent: null,
      defaults: selection,
      ...(isUserSend
        ? {
            unread: false,
            lastSeenI: seenIndex >= 0 ? seenIndex : null,
          }
        : {}),
    });
  }

  /**
   * What a turn sees before the user's message: the views, then the state of
   * the world, which is read now so every turn sees it as it is.
   */
  async function turnContext(
    sage: Sage,
    view: string,
    turnProjectId: string | null = sage.projectId,
  ): Promise<string[]> {
    const date = `Date: ${new Date().toString()}`;
    const briefingState = briefings.turnContext(
      sage.id,
      sage.lastSeenI,
      chatOf(sage.id).stats().messages,
    );
    if (sage.envoyId !== null) {
      return [
        view,
        [date, ...(await envoyState(sage.envoyId)), briefingState]
          .filter((part): part is string => part !== null)
          .join("\n\n"),
      ];
    }
    const specialists = specialistsText(
      await listSpecialists(turnProjectId ?? sage.projectId),
    );
    if (sage.parentId === null) {
      const open = sages.filter(
        (acolyte) =>
          acolyte.parentId === sage.id && acolyte.archivedAt === null,
      );
      const acolytes =
        open.length === 0
          ? "Your acolytes: none."
          : [
              "Your acolytes:",
              ...open.map(
                (acolyte) =>
                  `- "${acolyte.name}" (acolyte ${acolyte.id}, since ${acolyte.createdAt}${acolyte.running ? ", working" : ""}): ${acolyte.topic || "no focus given"}`,
              ),
            ].join("\n");
      const waiting = [...rounds.values()].filter(
        (round) => round.sageId === sage.id,
      );
      const openRounds =
        waiting.length === 0
          ? null
          : [
              "Open acolyte rounds:",
              ...waiting.map(
                (round) =>
                  `- "${round.name}" (since ${new Date(round.startedAt).toISOString()}): waiting on ${nameList(round.pending)}; replied: ${nameList(round.replied)}`,
              ),
            ].join("\n");
      return [
        view,
        [date, acolytes, openRounds, briefingState, specialists]
          .filter((part): part is string => part !== null)
          .join("\n\n"),
      ];
    }
    const parent = findSage(sage.parentId);
    const acolyte = [
      `You are ${sage.name}, an acolyte of ${parent.name}: a sage under it, focused on ${sage.topic === "" ? "one part of its work" : sage.topic}. ${parent.name}'s chat comes first, inside <main> tags, then your own view.`,
      `Both are your memory: zoom ${parent.name}'s with "main". Keep to your focus, and you cannot open acolytes. When a piece of work is done, say so: the user may go on here, or close this chat and send its summary to ${parent.name}. A message starting "[acolyte of ${parent.name}] message" is from ${parent.name} itself: your last reply in that turn goes back to it, so end with what it asked for.`,
      parent.instructions === ""
        ? null
        : `\n# ${parent.name}'s instructions, which you follow too\n${parent.instructions}`,
    ]
      .filter((line) => line !== null)
      .join(" ");
    return [
      // Use the lead's 16–32 KB compact view so <main> + <chat> + state stays
      // well under provider prompt limits (e.g. Antigravity's ~192 KB cap).
      // Every line is still zoomable via sage_zoom(id, n, "main").
      mainView(chatOf(parent.id).renderCompact()),
      view,
      [date, acolyte, briefingState, specialists]
        .filter((part): part is string => part !== null)
        .join("\n\n"),
    ];
  }

  /** What an Envoy's chat sees after its view: the Envoy, its lanes as they are now, the projects and specialists. */
  async function envoyState(envoyId: string): Promise<string[]> {
    const envoy = envoys.get(envoyId);
    if (envoy === null) return ["This Envoy no longer exists."];
    const envoyProjectIds = new Set([
      envoy.projectId,
      ...envoy.lanes
        .filter((lane) => lane.replacedBy === null)
        .map((lane) => lane.projectId),
    ]);
    const [projects, known] = await Promise.all([
      bb.sdk.projects.list({ includePersonal: false }).catch(() => []),
      listSpecialists(envoyProjectIds),
    ]);
    const projectName = (id: string) =>
      projects.find((each) => each.id === id)?.name ?? id;
    const lanes = await Promise.all(
      envoy.lanes.map(async (lane) => {
        const status = lane.replacedBy
          ? `replaced by lane ${lane.replacedBy}`
          : lane.threadId
          ? await bb.sdk.threads
              .get({ threadId: lane.threadId })
              .then((thread) => (thread.archivedAt ? "archived" : thread.status), () => "unknown")
          : lane.creation;
        return `- "${lane.name}" (lane ${lane.id}, ${projectName(lane.projectId)}${lane.threadId ? `, @thread:${lane.threadId}` : ""}, ${status})${lane.error ? ` error: ${lane.error}` : ""}${lane.prs.length ? `; PRs: ${lane.prs.map((pr) => pr.url).join(", ")}` : ""}`;
      }),
    );
    return [
      `Envoy "${envoy.name}" (${envoy.id}): ${envoy.lifecycle}${envoy.issue ? `; issue ${envoy.issue.key} ${envoy.issue.url}` : ""}; default project ${projectName(envoy.projectId)}.`,
      lanes.length ? ["Your lanes:", ...lanes].join("\n") : "Your lanes: none yet.",
      `Projects for lanes: ${projects.map((each) => `${each.name} (${each.id})`).join(", ") || "none listed"}`,
      known === null
        ? "Specialists: unavailable right now."
        : `Specialists (lanes hand off their own; use sage_handoff with a lane only when it can't): ${known.map((each) => `${each.name} (${each.description || "no description"})`).join("; ") || "none"}`,
    ];
  }

  // --- Acolytes ---

  async function openAcolyte(
    parentId: string,
    name: string,
    focus: string,
    /** The sage's brief, which the acolyte starts working on at once. */
    brief: string | null,
    /** Where the opening turn works: the main chat's running turn's place. */
    place?: { projectId: string; environmentId: string | null },
  ): Promise<Sage> {
    const parent = findSage(parentId);
    if (parent.parentId !== null) {
      throw new Error("An acolyte cannot open acolytes of its own");
    }
    const now = new Date().toISOString();
    const acolyte = sageSchema.parse({
      id: randomUUID().slice(0, 8),
      name,
      topic: focus,
      // The lead's instructions reach it with every turn; these are its own.
      instructions: "",
      projectId: parent.projectId,
      parentId,
      defaults:
        place === undefined
          ? parent.defaults
          : {
              ...parent.defaults,
              projectId: place.projectId,
              ...(place.environmentId === null
                ? {}
                : {
                    environment: {
                      type: "reuse",
                      environmentId: place.environmentId,
                    },
                  }),
            },
      createdAt: now,
      updatedAt: now,
    });
    await writeSages([...sages, acolyte]);
    nudgeSidebar(bb);
    const about = [
      focus === "" ? null : `Focus: ${focus}`,
      brief ??
        (place === undefined
          ? "Opened by the user."
          : `Opened by ${parent.name}, for the user to start.`),
    ]
      .filter((line) => line !== null)
      .join("\n\n");
    chatOf(parentId).append(
      "acolyte",
      `${acolyteHead(acolyte, "opened")}\n\n${about}`,
    );
    const opening = `[acolyte of ${parent.name}] opened: ${name}\n\n${about}`;
    if (brief === null || acolyte.defaults === null) {
      chatOf(acolyte.id).append("acolyte", opening);
      return acolyte;
    }
    return serial(acolyte.id, () =>
      send(
        acolyte.id,
        turnRequestSchema.parse({
          ...acolyte.defaults,
          input: [
            { type: "text", text: `Opened by ${parent.name}`, mentions: [] },
            {
              type: "text",
              text: brief,
              visibility: "agent-only",
              mentions: [],
            },
          ],
        }),
        { kind: "acolyte", log: opening },
      ),
    );
  }

  /**
   * Puts a sage under a lead as its acolyte, or with null makes it its own
   * lead again. Its chat stays its own; the leads' chats record the move.
   */
  async function moveSage(id: string, parentId: string | null): Promise<void> {
    const sage = findSage(id);
    if (sage.parentId === parentId) return;
    if (parentId !== null) {
      const lead = findSage(parentId);
      if (lead.id === id) throw new Error("A sage cannot be its own acolyte");
      if (lead.parentId !== null) {
        throw new Error(`${lead.name} is itself an acolyte`);
      }
      if (sages.some((each) => each.parentId === id)) {
        throw new Error(`${sage.name} has acolytes of its own`);
      }
    }
    if (sage.parentId !== null) {
      chatOf(sage.parentId).append("acolyte", acolyteHead(sage, "left"));
    }
    if (parentId !== null) {
      chatOf(parentId).append(
        "acolyte",
        `${acolyteHead(sage, "joined")}\n\nFocus: ${sage.topic || "none given"}`,
      );
    }
    await updateSage(id, { parentId, archivedAt: null, closing: false });
    nudgeSidebar(bb);
  }

  /** The acolyte's chat, written down for its main chat by the cheap model. */
  async function acolyteSummary(acolyte: Sage): Promise<string> {
    const chat = chatOf(acolyte.id);
    let log = chat
      .history(null, 100_000)
      .map((message) => `${message.kind}: ${message.text}`)
      .join("\n\n");
    // A long acolyte is read as its view, as the sage would.
    if (Buffer.byteLength(log) > 150_000) {
      await chat.settled();
      log = chat.render();
    }
    const summary = (
      await runModel(
        acolyte.id,
        ACOLYTE_SUMMARY_PROMPT,
        `<acolyte>\n${log}\n</acolyte>\nName: ${acolyte.name}\nFocus: ${acolyte.topic || "none given"}`,
        AbortSignal.timeout(300_000),
      )
    ).trim();
    if (summary === "") throw new Error("The summary came back empty");
    return summary;
  }

  async function archiveAcolyte(id: string): Promise<Sage> {
    const { threadId } = findSage(id);
    if (threadId !== null) bb.sdk.threads.archive({ threadId }).catch(() => {});
    const archived = await updateSage(id, {
      archivedAt: new Date().toISOString(),
      closing: false,
      running: false,
    });
    nudgeSidebar(bb);
    return archived;
  }

  async function closeAcolyte(id: string, summary: boolean): Promise<Sage> {
    const acolyte = findSage(id);
    if (acolyte.parentId === null)
      throw new Error(`${acolyte.name} is not an acolyte`);
    if (acolyte.archivedAt !== null || acolyte.closing) return acolyte;
    const parentId = acolyte.parentId;
    if (acolyte.running && acolyte.threadId !== null) {
      await bb.sdk.threads.stop({ threadId: acolyte.threadId }).catch(() => {});
    }
    if (!summary) {
      chatOf(parentId).append(
        "acolyte",
        `${acolyteHead(acolyte, "archived")}\n\nClosed without a summary.`,
      );
      return archiveAcolyte(id);
    }
    const closing = await updateSage(id, { closing: true, error: null });
    // The summary takes a model call: the acolyte shows as closing meanwhile.
    serial(id, async () => {
      await drain(id).catch(() => {});
      const text = `${acolyteHead(acolyte, "closed")}\n\n${await acolyteSummary(acolyte)}`;
      await serial(parentId, async () => {
        try {
          await deliver(
            parentId,
            acolyte.threadId,
            `Acolyte "${acolyte.name}" closed with a summary`,
            text,
            "acolyte",
          );
        } catch (cause) {
          chatOf(parentId).append("acolyte", text);
          bb.log.warn(
            `could not deliver an acolyte summary: ${errorText(cause)}`,
          );
        }
      });
      await archiveAcolyte(id);
    }).catch(async (cause) => {
      bb.log.warn(`could not close an acolyte: ${errorText(cause)}`);
      await updateSage(id, {
        closing: false,
        error: `Closing failed: ${errorText(cause)}`,
      }).catch(() => {});
    });
    return closing;
  }

  async function reopenAcolyte(id: string): Promise<Sage> {
    const acolyte = findSage(id);
    if (acolyte.parentId === null || acolyte.archivedAt === null)
      return acolyte;
    chatOf(acolyte.parentId).append(
      "acolyte",
      acolyteHead(acolyte, "reopened"),
    );
    const reopened = await updateSage(id, { archivedAt: null });
    nudgeSidebar(bb);
    return reopened;
  }

  // --- Specialists ---

  async function listSpecialists(
    scope?: string | ReadonlySet<string> | null,
  ): Promise<Specialist[] | null> {
    try {
      const { specialists } = await bb.sdk.plugins.callRpc({
        pluginId: "specialists",
        method: "specialists_list",
        input: null,
        outputSchema: z.object({ specialists: z.array(specialistSchema) }),
      });
      if (scope === undefined) return specialists;
      if (scope === null) {
        return specialists.filter((each) => each.projectId === null);
      }
      if (typeof scope === "string") {
        return specialists.filter(
          (each) => each.projectId === null || each.projectId === scope,
        );
      }
      return specialists.filter(
        (each) => each.projectId === null || scope.has(each.projectId),
      );
    } catch (cause) {
      bb.log.warn(`could not list specialists: ${errorText(cause)}`);
      return null;
    }
  }

  /** Specialist threads a sage handed work to, until they report back. */
  interface Worker {
    sageId: string;
    specialist: string;
    /** For an acolyte asked as part of a round: the round's key and the acolyte. */
    round?: { key: string; acolyte: string };
    /** For a specialist: when it was handed the work, and on what model. */
    startedAt?: number;
    model?: string | null;
    /** Follow-ups sent while it ran, which may run after it goes idle. */
    queued?: number;
    /** Optional follow-up specialist chain to run automatically once this step completes. */
    chain?: WorkerChain;
  }
  const workers = new Map(
    Object.entries(
      (await bb.storage.kv.get<Record<string, Worker>>("workers")) ?? {},
    ),
  );
  const saveWorkers = () =>
    bb.storage.kv.set("workers", Object.fromEntries(workers));
  /** Specialists that just finished, shown a little longer, by thread id. */
  const finished = new Map<string, SpecialistRun & { sageId: string }>();
  const LINGER_MS = 30_000;
  /** Sages currently spawning the next step of a specialist chain. */
  const advancingChains = new Map<string, number>();
  function adjustAdvancingChains(sageId: string, delta: 1 | -1) {
    const next = (advancingChains.get(sageId) ?? 0) + delta;
    if (next <= 0) advancingChains.delete(sageId);
    else advancingChains.set(sageId, next);
  }
  /** True while this sage has at least one specialist handoff still running. */
  function hasRunningSpecialists(sageId: string): boolean {
    if ((advancingChains.get(sageId) ?? 0) > 0) return true;
    for (const worker of workers.values()) {
      if (worker.sageId === sageId && worker.startedAt != null) return true;
    }
    return false;
  }
  /** The specialists a sage's header shows: running ones, then recent ends. */
  function specialistRuns(sageId: string): SpecialistRun[] {
    const running = [...workers]
      .filter(
        ([, worker]) => worker.sageId === sageId && worker.startedAt != null,
      )
      .map(([threadId, worker]) => ({
        threadId,
        name: worker.specialist,
        model: worker.model ?? null,
        status: "running" as const,
        startedAt: worker.startedAt!,
        endedAt: null,
        ...(worker.chain === undefined
          ? {}
          : {
              chain: {
                step: worker.chain.step,
                total: worker.chain.total,
                remaining: worker.chain.remaining.map((each) => each.specialist),
              },
            }),
      }));
    const ended = [...finished.values()]
      .filter((run) => run.sageId === sageId)
      .map(({ sageId: _sageId, ...run }) => run);
    return [...running, ...ended];
  }

  /**
   * Acolyte messages a sage sent as one round, until every acolyte in it has
   * replied. Nothing is held back: each reply still arrives at once, saying
   * who the round is still waiting on, so the sage knows where it stands.
   */
  interface Round {
    sageId: string;
    name: string;
    startedAt: number;
    pending: string[];
    replied: string[];
  }
  const ROUND_TIMEOUT_MS = 30 * 60_000;
  const rounds = new Map(
    Object.entries(
      (await bb.storage.kv.get<Record<string, Round>>("rounds")) ?? {},
    ),
  );
  const saveRounds = () =>
    bb.storage.kv.set("rounds", Object.fromEntries(rounds));
  const roundTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const roundKey = (sageId: string, name: string) => `${sageId}:${name}`;
  const nameList = (names: string[]) => names.join(", ") || "none";

  function scheduleRound(key: string) {
    const round = rounds.get(key);
    if (round === undefined || roundTimers.has(key)) return;
    const left = round.startedAt + ROUND_TIMEOUT_MS - Date.now();
    roundTimers.set(
      key,
      setTimeout(() => expireRound(key), Math.max(0, left)),
    );
  }
  /** Adds an acolyte to a round, opening the round if it is new. */
  async function joinRound(sageId: string, name: string, acolyte: string) {
    const key = roundKey(sageId, name);
    const round = rounds.get(key) ?? {
      sageId,
      name,
      startedAt: Date.now(),
      pending: [],
      replied: [],
    };
    // A follow-up to an acolyte that already replied waits for it again.
    round.replied = round.replied.filter((each) => each !== acolyte);
    if (!round.pending.includes(acolyte)) round.pending.push(acolyte);
    rounds.set(key, round);
    await saveRounds();
    scheduleRound(key);
    return { key, round };
  }
  function roundStatus(round: Round): string {
    return round.pending.length === 0
      ? `Round "${round.name}" complete: all ${round.replied.length} replied (${nameList(round.replied)}). Reconcile the replies together now.`
      : `Round "${round.name}": ${round.replied.length} of ${round.replied.length + round.pending.length} replied; still waiting on ${nameList(round.pending)}.`;
  }
  /** Marks an acolyte's reply in its round, and says where the round stands. */
  function roundReply(key: string, acolyte: string): string | null {
    const round = rounds.get(key);
    if (round === undefined || !round.pending.includes(acolyte)) return null;
    round.pending = round.pending.filter((each) => each !== acolyte);
    round.replied.push(acolyte);
    if (round.pending.length === 0) {
      rounds.delete(key);
      clearTimeout(roundTimers.get(key));
      roundTimers.delete(key);
    }
    saveRounds().catch(() => {});
    return roundStatus(round);
  }
  /** Closes a round that waited too long, naming who never replied. */
  function expireRound(key: string) {
    roundTimers.delete(key);
    const round = rounds.get(key);
    if (round === undefined) return;
    rounds.delete(key);
    saveRounds().catch(() => {});
    const note = `[round "${round.name}"] closed after ${ROUND_TIMEOUT_MS / 60_000} minutes; no reply yet from ${nameList(round.pending)}. Replied: ${nameList(round.replied)}. Go on with what you have; a late reply still arrives as usual.`;
    serial(round.sageId, async () => {
      try {
        await deliver(
          round.sageId,
          null,
          `Round "${round.name}" timed out`,
          note,
        );
      } catch (cause) {
        chatOf(round.sageId).append("work", note);
        throw cause;
      }
    }).catch((cause) =>
      bb.log.warn(`could not deliver a round timeout: ${errorText(cause)}`),
    );
  }
  for (const key of rounds.keys()) scheduleRound(key);
  /**
   * Reports sent into a running turn by their one-line notice, so its log
   * records the whole report as work.
   */
  const reports = new Map<string, { kind: Kind; text: string }[]>();

  /**
   * Brings a specialist's report into the sage's chat: between the tool
   * calls of the running turn, or as a new turn when the sage is idle.
   */
  async function deliver(
    sageId: string,
    senderId: string | null,
    notice: string,
    report: string,
    kind: Kind = "work",
  ): Promise<void> {
    // The user sees one line from the specialist's thread; the agent gets
    // the whole report, and so does the chat's log.
    const input = [
      { type: "text", text: notice, mentions: [] },
      { type: "text", text: report, visibility: "agent-only", mentions: [] },
    ];
    await drain(sageId);
    const sage = findSage(sageId);
    if (sage.running && sage.threadId !== null) {
      reports.set(notice, [
        ...(reports.get(notice) ?? []),
        { kind, text: report },
      ]);
      await bb.sdk.threads.send({
        threadId: sage.threadId,
        mode: "auto",
        input,
        ...(senderId === null ? {} : { senderThreadId: senderId }),
      } as unknown as Parameters<typeof bb.sdk.threads.send>[0]);
      return;
    }
    const defaults =
      sage.defaults ?? (await resolveTurnDefaultsForSage(sage));
    await send(sageId, turnRequestSchema.parse({ ...defaults, input }), {
      kind,
      log: report,
    });
  }
  function workerDone(
    threadId: string,
    outcome: "finished" | "failed",
    getOutput: () => Promise<string>,
  ) {
    const worker = workers.get(threadId);
    if (worker === undefined) return;
    // A follow-up queued behind this turn runs next: keep tracking the
    // worker so that turn's report is delivered too.
    const queued = worker.queued ?? 0;
    if (queued > 0) {
      const kept = { ...worker, queued: queued - 1, startedAt: Date.now() };
      workers.set(threadId, kept);
      dropIfSettled(threadId, kept);
    } else {
      workers.delete(threadId);
      watchStates.delete(threadId);
    }
    saveWorkers().catch(() => {});
    if (worker.startedAt != null && queued === 0) {
      finished.set(threadId, {
        sageId: worker.sageId,
        threadId,
        name: worker.specialist,
        model: worker.model ?? null,
        status: outcome === "failed" ? "failed" : "done",
        startedAt: worker.startedAt,
        endedAt: Date.now(),
        ...(worker.chain === undefined
          ? {}
          : {
              chain: {
                step: worker.chain.step,
                total: worker.chain.total,
                remaining: worker.chain.remaining.map((each) => each.specialist),
              },
            }),
      });
      publish();
      nudgeSidebar(bb);
      setTimeout(() => {
        finished.delete(threadId);
        publish();
      }, LINGER_MS).unref?.();
    }
    // A report for a closed acolyte goes to its main chat instead.
    let sage = sages.find((candidate) => candidate.id === worker.sageId);
    if (sage?.archivedAt != null && sage.parentId !== null) {
      sage = sages.find((candidate) => candidate.id === sage!.parentId);
    }
    if (sage === undefined) return;
    const sageId = sage.id;
    const chain = queued === 0 ? worker.chain : undefined;
    // Intermediate chain step succeeded: spawn the next specialist directly
    // without waking the sage.
    if (
      outcome !== "failed" &&
      chain !== undefined &&
      chain.remaining.length > 0
    ) {
      const [nextStep, ...rest] = chain.remaining;
      const completedSteps: CompletedChainStep[] = [
        ...chain.completed,
        { specialist: worker.specialist, threadId, step: chain.step },
      ];
      adjustAdvancingChains(worker.sageId, 1);
      void (async () => {
        let output = "";
        try {
          output = await getOutput();
          const [known, target] = await Promise.all([
            listSpecialists(),
            nextStep!.project === undefined
              ? null
              : resolveProject(nextStep!.project),
          ]);
          const nextProjectId = target?.id ?? chain.projectId;
          const nextEnvironmentId =
            target !== null ? null : chain.environmentId;
          const nextTask = formatChainStepTask({
            step: chain.step + 1,
            total: chain.total,
            task: nextStep!.task,
            previousSpecialist: worker.specialist,
            previousThreadId: threadId,
            previousReport: output,
            priorSteps: chain.completed,
          });
          const { threadId: nextWorkerId } = await bb.sdk.plugins.callRpc({
            pluginId: "specialists",
            method: "specialists_handoff",
            input: buildSpecialistsHandoffInput({
              specialist: nextStep!.specialist,
              task: nextTask,
              projectId: nextProjectId,
              environmentId: nextEnvironmentId,
              requestedBy: chain.requestedBy,
              reasoningLevel: nextStep!.reasoningLevel,
            }),
            outputSchema: z.object({
              threadId: z.string(),
              delivery: followUpDeliverySchema.optional(),
            }),
          });
          const listed = known?.find(
            (each) =>
              each.name.toLowerCase() === nextStep!.specialist.toLowerCase() &&
              (each.projectId === null || each.projectId === nextProjectId),
          );
          workers.set(nextWorkerId, {
            sageId: worker.sageId,
            specialist: nextStep!.specialist,
            startedAt: Date.now(),
            model: formatWorkerModelLabel(listed, nextStep!.reasoningLevel),
            queued: 0,
            chain: {
              step: chain.step + 1,
              total: chain.total,
              remaining: rest,
              completed: completedSteps,
              projectId: nextProjectId,
              environmentId: nextEnvironmentId,
              requestedBy: chain.requestedBy,
            },
          });
          finished.delete(nextWorkerId);
          await saveWorkers();
          await bb.storage.kv.set(`handoff:${nextWorkerId}`, worker.sageId);
          adjustAdvancingChains(worker.sageId, -1);
          publish();
          nudgeSidebar(bb);
        } catch (cause) {
          adjustAdvancingChains(worker.sageId, -1);
          publish();
          nudgeSidebar(bb);
          const failureText = formatChainAdvanceErrorReport({
            failedStep: chain.step + 1,
            total: chain.total,
            nextSpecialist: nextStep!.specialist,
            error: errorText(cause),
            previousSpecialist: worker.specialist,
            previousThreadId: threadId,
            previousOutput: output,
            completed: completedSteps,
            skipped: rest.map((each) => each.specialist),
          });
          await serial(sageId, async () => {
            try {
              await deliver(
                sageId,
                threadId,
                `${nextStep!.specialist} failed to start (chain step ${chain.step + 1}/${chain.total})`,
                failureText,
              );
            } catch (deliverCause) {
              chatOf(sageId).append("work", failureText);
              throw deliverCause;
            } finally {
              await maybeAutoDisarmWatch(sageId).catch(() => {});
            }
          });
        }
      })().catch((cause) =>
        bb.log.warn(`could not advance specialist chain: ${errorText(cause)}`),
      );
      return;
    }
    serial(sageId, async () => {
      const status =
        worker.round === undefined
          ? null
          : roundReply(worker.round.key, worker.round.acolyte);
      const output = await getOutput();
      let baseText: string;
      if (chain !== undefined) {
        baseText =
          outcome === "failed"
            ? formatChainFailureReport({
                specialist: worker.specialist,
                threadId,
                error: output,
                step: chain.step,
                total: chain.total,
                completed: chain.completed,
                skipped: chain.remaining.map((each) => each.specialist),
              })
            : formatChainFinalReport({
                specialist: worker.specialist,
                threadId,
                output,
                step: chain.step,
                total: chain.total,
                completed: chain.completed,
              });
      } else {
        baseText =
          outcome === "failed"
            ? `[${worker.specialist}] failed (thread ${threadId}): ${output}`
            : `[${worker.specialist}] report (thread ${threadId}):\n${output}`;
      }
      const text = baseText + (status === null ? "" : `\n\n${status}`);
      try {
        await deliver(
          sageId,
          threadId,
          `${worker.specialist} ${outcome}`,
          text,
        );
      } catch (cause) {
        // Undelivered, the report still joins the chat, so the sage sees it
        // in the view at its next turn.
        chatOf(sageId).append("work", text);
        throw cause;
      } finally {
        await maybeAutoDisarmWatch(sageId).catch(() => {});
      }
    }).catch((cause) =>
      bb.log.warn(`could not deliver a specialist report: ${errorText(cause)}`),
    );
  }
  /** Stops tracking a re-armed worker whose follow-up never ran on its own. */
  function dropIfSettled(threadId: string, kept: Worker) {
    void (async () => {
      const [thread, queued] = await Promise.all([
        bb.sdk.threads.get({ threadId }),
        bb.sdk.threads.queuedMessages.list({ threadId }),
      ]);
      if (thread.status === "active" || queued.length > 0) return;
      if (workers.get(threadId) !== kept) return;
      workers.delete(threadId);
      await saveWorkers();
      publish();
      if (kept.startedAt != null) nudgeSidebar(bb);
    })().catch((cause) =>
      bb.log.warn(`could not check a specialist's follow-up: ${errorText(cause)}`),
    );
  }
  /** Brings how an Envoy's turn ended to the sage that started it. */
  function reportEnvoy(envoy: Envoy, outcome: string, text: string) {
    const sage = sages.find((each) => each.id === envoy.reportTo?.sageId);
    if (sage === undefined) return;
    // A closed acolyte's Envoy reports to its main chat instead.
    const target =
      sage.archivedAt !== null && sage.parentId !== null
        ? findSage(sage.parentId)
        : sage;
    const report = envoy.chatId
      ? `[Envoy ${envoy.name}] ${outcome} (Envoy ${envoy.id}; answer with bb sages envoy tell ${envoy.id} "<message>"):\n${text}`
      : `[Envoy ${envoy.name}] ${outcome} (thread ${envoy.threadId}):\n${text}`;
    serial(target.id, async () => {
      try {
        await deliver(
          target.id,
          envoy.chatId ? null : envoy.threadId,
          `Envoy ${envoy.name} ${outcome}`,
          report,
        );
      } catch (cause) {
        chatOf(target.id).append("work", report);
        throw cause;
      }
    }).catch((cause) =>
      bb.log.warn(`could not deliver an Envoy report: ${errorText(cause)}`),
    );
  }
  /**
   * True when a worker's latest completed turn switched environment
   * directories via `update_environment_directory`, so bb is about to start a
   * continuation turn in the new directory and this `thread.idle` is not the
   * worker's final completion.
   */
  async function isContinuingEnvironmentSwitch(thread: {
    id: string;
    environmentId?: string | null;
  }): Promise<boolean> {
    let events: Awaited<ReturnType<typeof bb.sdk.threads.events.list>>;
    try {
      events = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: ["turn/completed", "system/operation"],
        order: "desc",
        limit: "20",
      });
    } catch {
      return false;
    }
    return hasEnvironmentDirectorySwitchInLatestTurn(
      events,
      thread.environmentId ?? null,
    );
  }
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (!workers.has(thread.id)) return;
    void (async () => {
      if (await isContinuingEnvironmentSwitch(thread)) return;
      workerDone(thread.id, "finished", async () => {
        return (
          lastAssistantText ??
          JSON.stringify(await bb.sdk.threads.output({ threadId: thread.id }))
        );
      });
    })().catch((cause) =>
      bb.log.warn(`could not handle worker idle: ${errorText(cause)}`),
    );
  });
  bb.events.on("thread.failed", ({ thread, error }) =>
    workerDone(thread.id, "failed", async () => error ?? "no error given"),
  );

  // --- Opt-in trajectory watcher ---
  const watchStates = new Map<string, ThreadWatchState>();
  const watcherAbort = new AbortController();

  function effectiveProjectIdForSage(sage: Sage): string | null {
    if (sage.projectId) return sage.projectId;
    if (sage.parentId !== null) {
      const lead = sages.find((each) => each.id === sage.parentId);
      if (lead?.projectId) return lead.projectId;
    }
    const defaultsProjectId = (sage.defaults as { projectId?: unknown } | null)
      ?.projectId;
    return typeof defaultsProjectId === "string" && defaultsProjectId
      ? defaultsProjectId
      : null;
  }

  function clearWatchStatesForSage(sageId: string): void {
    for (const [threadId, state] of watchStates) {
      if (state.sageId === sageId) watchStates.delete(threadId);
    }
  }

  function ackWatchThreadForSage(
    sageId: string,
    threadId: string,
    note?: string,
  ): { sage: Sage; threadId: string; note: string } {
    const sage = findSage(sageId);
    if (!sage.watch?.active) {
      throw new Error(`Sage "${sage.name}" (${sage.id}) is not currently being watched`);
    }
    let state = watchStates.get(threadId);
    if (!state || state.sageId !== sage.id) {
      const worker = workers.get(threadId);
      const isDirect = sage.threadId === threadId;
      state = createThreadWatchState({
        threadId,
        sageId: sage.id,
        role: isDirect
          ? sage.parentId === null
            ? "sage"
            : "acolyte"
          : "specialist",
        specialistName: worker?.specialist ?? null,
      });
      watchStates.set(threadId, state);
    }
    ackWatchedThread(state, note);
    return { sage, threadId, note: note?.trim() ?? "" };
  }

  async function setSageWatch(
    id: string,
    opts: {
      active: boolean;
      persistent?: boolean;
      notes?: string;
      scope?: WatchScope;
      armedBy: "user" | "sage";
      armingThreadId?: string | null;
    },
  ): Promise<Sage> {
    const sage = findSage(id);
    if (!opts.active) {
      clearWatchStatesForSage(sage.id);
      return updateSage(sage.id, { watch: null });
    }
    if (sage.envoyId !== null) {
      throw new Error("Envoys cannot use the sage watcher");
    }
    if (sage.archivedAt !== null) {
      throw new Error("Archived acolytes cannot be watched");
    }
    const projectId = effectiveProjectIdForSage(sage);
    const auditor = activeSystemIssueTarget(projectId);
    if (auditor === null) {
      throw new Error(
        "No system auditor is configured for this project. Configure one in Sages settings first.",
      );
    }
    if (auditor.id === sage.id) {
      throw new Error(
        `"${sage.name}" is the configured system auditor for this project and cannot watch itself.`,
      );
    }
    const prev = sage.watch;
    const normalizedNotes =
      opts.notes !== undefined ? opts.notes.trim() : (prev?.notes ?? "");
    if (normalizedNotes.length > WATCH_NOTES_MAX_CHARS) {
      throw new Error(
        `Watch notes must be at most ${WATCH_NOTES_MAX_CHARS} characters (got ${normalizedNotes.length})`,
      );
    }
    const nextScope: WatchScope =
      opts.scope ??
      (prev?.active
        ? resolveWatchScope(prev)
        : defaultWatchScope(opts.armedBy));
    const directRole = sage.parentId === null ? "sage" : "acolyte";
    const targetThreadId = opts.armingThreadId ?? sage.threadId;
    if (nextScope === "specialists") {
      if (targetThreadId !== null) watchStates.delete(targetThreadId);
      if (sage.threadId !== null && sage.threadId !== targetThreadId) {
        watchStates.delete(sage.threadId);
      }
    } else if (
      targetThreadId !== null &&
      !watchStates.has(targetThreadId) &&
      (!prev?.active || resolveWatchScope(prev) !== "all")
    ) {
      const latestEvents = await bb.sdk.threads.events
        .list({
          threadId: targetThreadId,
          order: "desc",
          limit: "1",
        })
        .catch(() => []);
      const cursorSeq = extractLatestEventSeq(
        latestEvents as unknown as ReadonlyArray<{ seq?: unknown }>,
      );
      watchStates.set(
        targetThreadId,
        createThreadWatchState({
          threadId: targetThreadId,
          sageId: sage.id,
          role: directRole,
          specialistName: null,
          title: null,
          cursorSeq,
        }),
      );
    }
    const nextWatch: SageWatch = {
      active: true,
      persistent: opts.persistent ?? prev?.persistent ?? false,
      notes: normalizedNotes,
      armedAt: prev?.active ? prev.armedAt : new Date().toISOString(),
      armedBy: prev?.active ? prev.armedBy : opts.armedBy,
      scope: nextScope,
      lastCheckedAt: prev?.active ? prev.lastCheckedAt : null,
      flagsCount: prev?.active ? prev.flagsCount : 0,
    };
    return updateSage(sage.id, { watch: nextWatch });
  }

  async function maybeAutoDisarmWatch(sageId: string): Promise<void> {
    const sage = sages.find((each) => each.id === sageId);
    if (!sage?.watch?.active || sage.watch.persistent) return;
    if (sage.running || hasRunningSpecialists(sage.id)) return;
    clearWatchStatesForSage(sage.id);
    await updateSage(sage.id, { watch: null });
  }

  function watchedContextForThread(threadId: string): {
    sage: Sage;
    role: "sage" | "acolyte" | "specialist";
    specialistName: string | null;
  } | null {
    const directSage = sageOfThread(threadId);
    if (directSage) {
      const directRole = directSage.parentId === null ? "sage" : "acolyte";
      if (shouldWatchRole(directSage.watch, directRole)) {
        return {
          sage: directSage,
          role: directRole,
          specialistName: null,
        };
      }
    }
    const worker = workers.get(threadId);
    if (worker) {
      const owner = sages.find((each) => each.id === worker.sageId);
      if (owner && shouldWatchRole(owner.watch, "specialist")) {
        return {
          sage: owner,
          role: "specialist",
          specialistName: worker.specialist,
        };
      }
    }
    return null;
  }

  function onWatchedThreadActivity(threadId: string): void {
    const ctx = watchedContextForThread(threadId);
    if (ctx === null) return;
    void (async () => {
      let state = watchStates.get(threadId);
      if (!state || state.sageId !== ctx.sage.id) {
        const threadMeta = await bb.sdk.threads
          .get({ threadId })
          .catch(() => null);
        state = createThreadWatchState({
          threadId,
          sageId: ctx.sage.id,
          role: ctx.role,
          specialistName: ctx.specialistName,
          title: threadMeta?.title ?? null,
        });
        watchStates.set(threadId, state);
      }

      // Drain new events since cursorSeq in pages.
      for (;;) {
        const events = await bb.sdk.threads.events.list({
          threadId,
          afterSeq: String(state.cursorSeq),
          limit: String(EVENT_PAGE),
          types: ["client/turn/requested", "item/completed"],
        });
        if (events.length === 0) break;
        ingestThreadEvents(
          state,
          events as unknown as RawThreadEvent[],
        );
        if (events.length < EVENT_PAGE) break;
      }

      const currentSage = sages.find((each) => each.id === ctx.sage.id);
      if (!currentSage?.watch?.active) return;

      const now = Date.now();
      const reason = shouldEvaluateThread(state, now);
      if (reason === null) return;

      state.checking = true;
      state.stepsSinceCheck = 0;
      state.lastCheckedAt = now;
      try {
        const prompt = buildWatcherPrompt({
          state,
          sageName: currentSage.name,
          isAcolyte: currentSage.parentId !== null,
          watchNotes: currentSage.watch.notes,
          reason,
        });
        const choice =
          preferences.watcherModel ??
          preferences.summaryModel ??
          turnModel(currentSage.id);
        const raw = await runModel(
          currentSage.id,
          WATCHER_SYSTEM_PROMPT,
          prompt,
          watcherAbort.signal,
          choice,
        );
        const checkedAt = new Date().toISOString();
        const verdict = parseWatcherVerdict(raw);
        const issue =
          verdict === null
            ? null
            : verdictToSystemIssue(
                verdict,
                state,
                currentSage.name,
                currentSage.parentId !== null,
              );

        const latestSage = sages.find((each) => each.id === ctx.sage.id);
        if (latestSage?.watch?.active) {
          await updateSage(latestSage.id, {
            watch: {
              ...latestSage.watch,
              lastCheckedAt: checkedAt,
              flagsCount: latestSage.watch.flagsCount + (issue ? 1 : 0),
            },
          });
        }

        if (issue === null) return;

        const projectId = effectiveProjectIdForSage(currentSage);
        const target = activeSystemIssueTarget(projectId);
        if (target === null || target.id === currentSage.id) return;

        const [thread, project] = await Promise.all([
          bb.sdk.threads.get({ threadId }).catch(() => null),
          projectId
            ? bb.sdk.projects.get({ projectId }).catch(() => null)
            : Promise.resolve(null),
        ]);
        const caller: SystemIssueCaller = {
          threadId,
          role: "watcher",
          specialist: state.specialistName,
          title: thread?.title ?? state.title,
          project: project?.name ?? null,
          provider: thread?.providerId ?? null,
          watchedOwner: {
            sageId: currentSage.id,
            sageName: currentSage.name,
            isAcolyte: currentSage.parentId !== null,
          },
        };
        const entry = formatSystemIssue(issue, caller);
        const notice = formatSystemIssueNotice(issue);
        state.lastFlaggedAt = Date.now();
        state.flaggedSummaries.push(issue.summary);
        if (state.flaggedSummaries.length > 8) {
          state.flaggedSummaries = state.flaggedSummaries.slice(-8);
        }

        await serial(target.id, async () => {
          const freshTarget = activeSystemIssueTarget(projectId);
          if (freshTarget?.id !== target.id) return;
          try {
            await deliver(target.id, threadId, notice, entry, "work");
          } catch (cause) {
            bb.log.warn(
              `watcher could not actively deliver issue to ${target.name}: ${errorText(cause)}`,
            );
            chatOf(target.id).append("work", entry);
            await updateSage(target.id, { unread: true });
          }
        });
      } finally {
        state.checking = false;
      }
    })().catch((cause) => {
      if (!watcherAbort.signal.aborted) {
        bb.log.warn(`watcher check failed for ${threadId}: ${errorText(cause)}`);
      }
    });
  }

  function sageOfThread(threadId: string): Sage | undefined {
    return sages.find((sage) => sage.threadId === threadId);
  }
  function follow(threadId: string, after?: (sage: Sage) => Promise<unknown>) {
    const sage = sageOfThread(threadId);
    if (sage === undefined) return;
    serial(sage.id, async () => {
      await drain(sage.id);
      await after?.(sage);
    }).catch((cause) => bb.log.warn(`logging failed: ${errorText(cause)}`));
  }
  bb.events.on("experimental_thread.events", ({ thread }) => {
    follow(thread.id);
    onWatchedThreadActivity(thread.id);
  });
  bb.events.on("thread.idle", ({ thread }) =>
    follow(thread.id, async (sage) => {
      await updateSage(sage.id, {
        running: false,
        unread: true,
        // The next turn works where this one did. The environment exists
        // only once the thread has started, so it is read here.
        ...(thread.environmentId == null
          ? {}
          : {
              defaults: {
                ...findSage(sage.id).defaults,
                environment: {
                  type: "reuse",
                  environmentId: thread.environmentId,
                },
              },
            }),
      });
      watchStates.delete(thread.id);
      await maybeAutoDisarmWatch(sage.id);
      // A hidden thread's runtime is released by hand; the thread is kept.
      await bb.sdk.threads.stop({ threadId: thread.id }).catch(() => {});
    }),
  );
  bb.events.on("thread.failed", ({ thread, error }) =>
    follow(thread.id, async (sage) => {
      await updateSage(sage.id, {
        running: false,
        unread: true,
        error: error ?? "The turn failed",
      });
      watchStates.delete(thread.id);
      await maybeAutoDisarmWatch(sage.id);
    }),
  );
  // Catch up on what happened while the plugin was not loaded.
  for (const sage of sages) {
    if (sage.closing) {
      updateSage(sage.id, {
        closing: false,
        error: "Closing was interrupted; close it again",
      }).catch(() => {});
    }
    if (sage.threadId === null) continue;
    const { threadId } = sage;
    follow(threadId, async () => {
      const thread = await bb.sdk.threads.get({ threadId });
      if (sage.running && thread.status !== "active") {
        await updateSage(sage.id, { running: false });
      }
    });
  }

  /** Puts sages in this order; ids left out keep their place after these. */
  async function reorderSages(ids: string[]): Promise<string[]> {
    const rank = new Map(ids.map((id, index) => [id, index]));
    const ordered = [...sages].sort(
      (a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity),
    );
    await writeSages(ordered);
    return ordered.map((sage) => sage.id);
  }

  /** Sets which top-level sages are hidden from the sidebar. */
  async function setHiddenSages(hiddenIds: string[]): Promise<string[]> {
    const hiddenSet = new Set(hiddenIds);
    const now = new Date().toISOString();
    let changed = false;
    const next = sages.map((sage) => {
      if (sage.envoyId !== null || sage.parentId !== null) return sage;
      const hidden = hiddenSet.has(sage.id);
      if (sage.hidden === hidden) return sage;
      changed = true;
      return { ...sage, hidden, updatedAt: now };
    });
    if (changed) await writeSages(next);
    return sages
      .filter(
        (sage) => sage.envoyId === null && sage.parentId === null && sage.hidden,
      )
      .map((sage) => sage.id);
  }

  bb.ui.registerMentionProvider({
    id: "sage",
    label: "Sages",
    search: ({ query }) =>
      mentionItems(sages.filter((each) => each.envoyId === null), query),
    // Runs at send time; a throw blocks the send with this message.
    resolve(itemId) {
      const sage = findSage(itemId);
      const lead = sages.find((each) => each.id === sage.parentId);
      return { context: mentionContext(sage, lead) };
    },
  });

  bb.ui.registerMentionProvider({
    id: "envoy",
    label: "Envoys",
    search: ({ query }) => envoyMentionItems([...envoys.list()], query),
    // Runs at send time; a throw blocks the send with this message.
    resolve(itemId) {
      const envoy = envoys.get(itemId);
      if (!envoy) throw new Error(`Envoy not found: ${itemId}`);
      return { context: envoyMentionContext(envoy) };
    },
  });

  const withSpecialistActivity = (sage: Sage) => ({
    ...sage,
    hasActiveSpecialists: hasRunningSpecialists(sage.id),
  });

  registerSidebarSection(bb, {
    sages: () =>
      sages
        .filter((each) => each.envoyId === null)
        .map(withSpecialistActivity),
    chat: (id) => {
      const sage = sages.find((each) => each.id === id);
      return sage === undefined ? undefined : withSpecialistActivity(sage);
    },
    reorderSages,
    setHiddenSages,
    envoys: () => envoys.list(),
    hiddenBadges: () => preferences.hiddenEnvoyBadges,
  });

  bb.rpc.register(rpcContract, {
    sages_preferences: () => preferences,
    sages_set_preferences: async (patch) => {
      const next = preferencesSchema.parse({ ...preferences, ...patch });
      await bb.storage.kv.set("preferences", next);
      preferences = next;
      bb.realtime.publish(PREFERENCES_CHANGED, {});
      if (patch.hiddenEnvoyBadges) nudgeSidebar(bb);
      return preferences;
    },
    sages_projects: async () => ({
      projects: (await bb.sdk.projects.list({ includePersonal: false })).map(
        (project) => ({ id: project.id, name: project.name }),
      ),
    }),
    sages_list: async () => {
      const runsBySage = new Map(
        sages.map((sage) => [sage.id, specialistRuns(sage.id)]),
      );
      const threadIds = [
        ...new Set(
          [...runsBySage.values()].flatMap((runs) =>
            runs.map((run) => run.threadId),
          ),
        ),
      ];
      const titles = new Map<string, string | null>();
      if (threadIds.length > 0) {
        const fetched = await Promise.allSettled(
          threadIds.map((threadId) => bb.sdk.threads.get({ threadId })),
        );
        fetched.forEach((result, index) => {
          if (result.status === "fulfilled") {
            titles.set(threadIds[index]!, result.value.title ?? null);
          }
        });
      }
      return {
        sages: sages.map((sage) => ({
          ...sage,
          stats: chatOf(sage.id).stats(),
          specialists: (runsBySage.get(sage.id) ?? []).map((run) => ({
            ...run,
            title: titles.get(run.threadId) ?? run.title ?? null,
          })),
        })),
      };
    },
    sages_create: (input) => createUnder(input),
    sages_update: async ({ id, parentId, ...patch }) => {
      if (parentId !== undefined) await moveSage(id, parentId);
      return updateSage(id, patch);
    },
    sages_watch: ({ id, active, persistent, notes, scope }) =>
      setSageWatch(id, { active, persistent, notes, scope, armedBy: "user" }),
    sages_remove: async ({ id }) => ({ removed: await removeSage(id) }),
    sages_send: async ({ id, request, requestId }) => {
      findSage(id);
      if (requestId !== undefined && requests.has(requestId)) {
        return { sage: findSage(id), pending: false };
      }
      if (requestId !== undefined) {
        requests.add(requestId);
        // Remembers the latest ids only: enough to absorb a client's retry.
        if (requests.size > 500) {
          requests.delete(requests.values().next().value!);
        }
      }
      const target = findSage(id);
      if (target.envoyId !== null) {
        const envoy = envoys.get(target.envoyId);
        if (envoy?.lifecycle === "cancelled")
          throw new Error("This Envoy is cancelled");
        // The user's message resumes a parked or completed Envoy.
        if (envoy && envoy.lifecycle !== "active")
          await envoys.lifecycle(envoy.id, "active", true);
      }
      const sent = serial(id, async () => {
        const sage = await send(id, request);
        if (sage.threadId !== null) userTurnThreads.add(sage.threadId);
        return sage;
      }).then(
        () => true,
        async (cause: unknown) => {
          // Failed, it was never sent: the client may send it again.
          if (requestId !== undefined) requests.delete(requestId);
          if (requestId === undefined) throw cause;
          await updateSage(id, {
            unsent: { requestId, error: errorText(cause) },
          }).catch(() => {});
          throw cause;
        },
      );
      const done = await Promise.race([
        sent,
        sleep(SEND_ANSWER_MS).then(() => false),
      ]);
      if (!done) sent.catch(() => {});
      return { sage: findSage(id), pending: !done };
    },
    sages_reorder: async ({ ids }) => ({ ids: await reorderSages(ids) }),
    sages_seen: async ({ id }) => {
      const sage = findSage(id);
      const total = chatOf(id).stats().messages;
      const latestI = total > 0 ? total - 1 : null;
      const nextSeenI =
        latestI === null
          ? sage.lastSeenI
          : sage.lastSeenI === null
            ? latestI
            : Math.max(sage.lastSeenI, latestI);
      if (sage.unread || nextSeenI !== sage.lastSeenI) {
        await updateSage(id, { unread: false, lastSeenI: nextSeenI });
      }
      return { ok: true as const };
    },
    sages_stop: async ({ id }) => {
      const { threadId, running } = findSage(id);
      if (!running || threadId === null) return { ok: false };
      await bb.sdk.threads.stop({ threadId });
      return { ok: true };
    },
    sages_history: ({ id, before, limit }) => {
      findSage(id);
      return { messages: chatOf(id).history(before, limit) };
    },
    sages_briefings: ({ id }) => {
      findSage(id);
      return { briefings: briefings.listWithHistory(id) };
    },
    sages_open_acolyte: ({ id, name, focus }) =>
      serial(id, () => openAcolyte(id, name, focus, null)),
    sages_close_acolyte: ({ id, summary }) => closeAcolyte(id, summary),
    sages_reopen_acolyte: ({ id }) => reopenAcolyte(id),
  });

  // --- The sage's agent: instructions and memory tools ---

  /** The sage a thread is a turn of, by the thread's metadata. */
  async function sageOfTurn(threadId: string): Promise<Sage> {
    const { sageId } = (await bb.sdk.threads.getPluginMetadata({
      threadId,
    })) as { sageId?: unknown };
    if (typeof sageId !== "string") throw new Error("Not a sage's thread");
    return findSage(sageId);
  }
  /** The chat a turn reads: its own, or in an acolyte the main one. */
  async function chatOfThread(
    threadId: string,
    which: "main" | undefined,
  ): Promise<Chat> {
    const sage = await sageOfTurn(threadId);
    if (which === undefined) return chatOf(sage.id);
    if (sage.parentId === null) {
      throw new Error('This is the main chat: leave out "main"');
    }
    return chatOf(sage.parentId);
  }
  const chatParameter = z
    .enum(["main"])
    .optional()
    .describe('In an acolyte, "main" reads the lead sage\'s view instead');
  const toolResult = async (work: () => Promise<string>) => {
    try {
      return await work();
    } catch (cause) {
      return {
        content: [{ type: "text" as const, text: errorText(cause) }],
        isError: true,
      };
    }
  };
  bb.agents.registerTool({
    name: ZOOM_TOOL,
    description:
      "Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole.",
    instructions: TURN_PROMPT,
    presentation: {
      label: { pending: "Remembering", completed: "Remembered" },
    },
    parameters: z.object({
      id: z.number().int().min(0).describe("The line's first message"),
      n: z
        .number()
        .int()
        .min(1)
        .describe("How many messages the line covers: a power of 2"),
      chat: chatParameter,
    }),
    execute: ({ id, n, chat }, { threadId }) =>
      toolResult(async () => (await chatOfThread(threadId, chat)).zoom(id, n)),
  });
  bb.agents.registerTool({
    name: DATE_TOOL,
    description: "The date and time of message id.",
    parameters: z.object({
      id: z.number().int().min(0),
      chat: chatParameter,
    }),
    execute: ({ id, chat }, { threadId }) =>
      toolResult(async () => (await chatOfThread(threadId, chat)).date(id)),
  });
  const followUpModeSchema = z.enum(["steer", "queue"]);
  type FollowUpMode = z.infer<typeof followUpModeSchema>;
  const followUpDeliverySchema = z.enum(["started", "steered", "queued"]);
  type FollowUpDelivery = z.infer<typeof followUpDeliverySchema>;

  function formatFollowUpHeadline(
    specialist: string,
    workerId: string,
    delivery: FollowUpDelivery | undefined,
    requestedMode: FollowUpMode,
    laneName?: string,
  ): string {
    const lanePart = laneName === undefined ? "" : `, under the lane "${laneName}"`;
    const refPart =
      delivery === "queued" && requestedMode === "steer"
        ? ` (steering mid-turn was not supported; reference it to the user as @thread:${workerId})`
        : ` (reference it to the user as @thread:${workerId})`;
    if (delivery === "steered") {
      return `Steered ${specialist}'s active turn in thread ${workerId}${lanePart}${refPart}.`;
    }
    if (delivery === "queued") {
      return `Queued the follow-up for ${specialist} behind its active turn in thread ${workerId}${lanePart}${refPart}.`;
    }
    return `Sent the follow-up to ${specialist} in thread ${workerId}${lanePart}${refPart}.`;
  }

  /**
   * An Envoy's chat hands a specialist to one of its lanes: the specialist
   * is the lane's child, in its worktree, so it shows under the lane and
   * outlives the chat's turn. bb tells the lane when it finishes, and the
   * lane's report reaches the chat.
   */
  async function laneHandoff(
    envoyId: string,
    specialist: string,
    task: string,
    which: string,
    thread: string | undefined,
    mode: FollowUpMode | undefined,
    reasoningLevel: string | undefined,
  ): Promise<string> {
    const envoy = envoys.get(envoyId);
    if (envoy === null) throw new Error("This Envoy no longer exists");
    const key = which.toLowerCase();
    const lane =
      envoy.lanes.find((each) => each.id === which) ??
      envoy.lanes.find((each) => each.replacedBy === null && each.name.toLowerCase() === key);
    if (!lane?.threadId)
      throw new Error(`No open lane "${which}"; the lanes are listed after the view`);
    const { threadId: workerId, delivery } = await bb.sdk.plugins.callRpc({
      pluginId: "specialists",
      method: "specialists_handoff",
      input: buildSpecialistsHandoffInput({
        specialist,
        task,
        projectId: lane.projectId,
        environmentId: lane.environmentId,
        parentThreadId: lane.threadId,
        requestedBy: `The Envoy "${envoy.name}", for its lane "${lane.name}"`,
        thread,
        mode,
        reasoningLevel,
      }),
      outputSchema: z.object({
        threadId: z.string(),
        delivery: followUpDeliverySchema.optional(),
      }),
    });
    const headline =
      thread === undefined
        ? `Handed off to ${specialist} in thread ${workerId}, under the lane "${lane.name}" (reference it to the user as @thread:${workerId}).`
        : formatFollowUpHeadline(
            specialist,
            workerId,
            delivery,
            mode ?? "queue",
            lane.name,
          );
    return [
      headline,
      `The lane hears its result, and its report reaches this chat as a message starting "[lane ${lane.name}]". Do not wait for it or do its work meanwhile.`,
      `For follow-up work for ${specialist}, call sage_handoff again with this lane and \`thread: "${workerId}"\` (and \`mode: "steer"\` to redirect an active turn or \`mode: "queue"\` to wait for it to finish) so it keeps its context.`,
    ].join("\n");
  }
  /** A project by id or unambiguous name (case-insensitive), personal included. */
  async function resolveProject(raw: string) {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const exact = projects.find((each) => each.id === raw);
    if (exact) return exact;
    const key = raw.toLowerCase();
    const named = projects.filter((each) => each.name.toLowerCase() === key);
    if (named.length === 1) return named[0]!;
    const listed = projects.map((each) => `${each.name} (${each.id})`).join(", ");
    throw new Error(
      named.length > 1
        ? `More than one project is named "${raw}". Use its id: ${listed}`
        : `No project "${raw}". Projects: ${listed}`,
    );
  }
  bb.agents.registerTool({
    name: HANDOFF_TOOL,
    description:
      'Hand work to a specialist. It runs in its own thread in your workspace (or another project\'s base checkout) and its report reaches this chat as a message starting "[name]". Returns the thread\'s id; never wait for it. For follow-ups to a specialist you already handed work to, pass its thread.',
    instructions: HANDOFF_PROMPT,
    presentation: {
      label: {
        pending: "Handing off to specialist",
        completed: "Handed off to specialist",
      },
    },
    parameters: z.object({
      specialist: z.string().min(1).describe("The specialist's name"),
      task: z
        .string()
        .trim()
        .min(1)
        .max(100_000)
        .describe(
          "A self-contained brief: the specialist sees your workspace but none of this chat.",
        ),
      lane: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "In an Envoy's chat: pass the lane's name or id to hand off for that lane (the specialist runs as the lane's child, in its worktree, and the lane hears its result); omit it for a pre-lane or Envoy-level read-only check, whose report reaches this chat directly.",
        ),
      thread: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "The id of an existing thread for this specialist: sends the task there as a follow-up so it keeps its context (devices, files, findings) instead of spawning a fresh thread. Omit to start a new thread for unrelated work.",
        ),
      mode: followUpModeSchema
        .optional()
        .describe(
          'Only valid with `thread`: how to deliver the follow-up if the specialist is still running a turn. Use "steer" to inject into the active turn right away (for scope changes, course corrections, or urgent updates to in-flight work; falls back to queueing if the provider does not support steering, or starts a new turn if idle). Use "queue" (default) to wait until the current turn finishes before starting this follow-up (for independent next steps).',
        ),
      project: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "A project id or name (case-insensitive) to run the specialist in, in that project's base checkout, when the work is in another project than your workspace's. An Envoy's chat without a lane defaults to the Envoy's project. Cannot be combined with lane or thread.",
        ),
      reasoningLevel: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "Optional per-handoff reasoning level override for a new thread; omit to use the specialist's default unless its description calls for another level.",
        ),
      then: z
        .array(handoffChainStepSchema)
        .min(1)
        .max(MAX_CHAIN_STEPS)
        .optional()
        .describe(
          "Optional sequence of follow-up specialists to run automatically in order once this step finishes (up to 10 subsequent steps). Each step receives the prior step's final report and thread id automatically; only the final step's report wakes this chat. If any step fails, the chain stops immediately and reports the failure here. Cannot be combined with `lane`.",
        ),
    }),
    execute: (
      { specialist, task, lane, thread, mode, project, reasoningLevel, then },
      { threadId },
    ) =>
      toolResult(async () => {
        const sage = await sageOfTurn(threadId);
        const sageId = sage.id;
        validateSageHandoffOptions({
          project,
          lane,
          thread,
          mode,
          reasoningLevel,
          then,
        });
        if (sage.envoyId !== null && lane !== undefined)
          return laneHandoff(
            sage.envoyId,
            specialist,
            task,
            lane,
            thread,
            mode,
            reasoningLevel,
          );
        if (thread !== undefined) {
          const owner =
            workers.get(thread)?.sageId ??
            (await bb.storage.kv.get<string>(`handoff:${thread}`));
          if (owner !== sageId)
            throw new Error(
              `Thread ${thread} is not a handoff from ${sage.name}. Omit \`thread\` to start a new one.`,
            );
          if (then !== undefined && workers.get(thread)?.chain !== undefined) {
            throw new Error(
              `Thread ${thread} already has a pending specialist chain. Wait for it to finish or start a new handoff.`,
            );
          }
        }
        const [turn, existingThread, known, target] = await Promise.all([
          bb.sdk.threads.get({ threadId }),
          thread !== undefined && then !== undefined
            ? bb.sdk.threads.get({ threadId: thread })
            : null,
          listSpecialists(),
          project === undefined ? null : resolveProject(project),
        ]);
        // An Envoy's chat runs in the personal workspace, which has none of
        // the task's code: a new lane-less handoff runs in the Envoy's
        // project's base checkout instead.
        const envoy =
          target === null && thread === undefined && sage.envoyId !== null
            ? envoys.get(sage.envoyId)
            : null;
        const projectId =
          target?.id ??
          existingThread?.projectId ??
          envoy?.projectId ??
          turn.projectId;
        const environmentId =
          existingThread !== null
            ? (existingThread.environmentId ?? null)
            : projectId === turn.projectId
              ? (turn.environmentId ?? null)
              : null;
        const requestedBy =
          sage.envoyId === null
            ? `The sage "${sage.name}" (a long-running chat agent)`
            : `The Envoy "${sage.name}"`;
        // No parent thread: bb would report the result to this turn's
        // thread, which a later message may have replaced. The report is
        // delivered to the sage's chat instead.
        const { threadId: workerId, delivery } = await bb.sdk.plugins.callRpc({
          pluginId: "specialists",
          method: "specialists_handoff",
          input: buildSpecialistsHandoffInput({
            specialist,
            task,
            projectId,
            environmentId,
            requestedBy,
            thread,
            mode,
            reasoningLevel,
          }),
          outputSchema: z.object({
            threadId: z.string(),
            delivery: followUpDeliverySchema.optional(),
          }),
        });
        const listed = known?.find(
          (each) =>
            each.name.toLowerCase() === specialist.toLowerCase() &&
            (each.projectId === null || each.projectId === projectId),
        );
        const existing = workers.get(workerId);
        // A steered follow-up joins the currently running turn rather than
        // creating an additional queued turn behind it.
        const queued =
          existing === undefined
            ? 0
            : delivery === "steered"
              ? (existing.queued ?? 0)
              : (existing.queued ?? 0) + 1;
        const chain: WorkerChain | undefined =
          then !== undefined
            ? {
                step: 1,
                total: 1 + then.length,
                remaining: then,
                completed: [],
                projectId,
                environmentId,
                requestedBy,
              }
            : existing?.chain;
        workers.set(workerId, {
          sageId,
          specialist,
          startedAt:
            delivery === "steered" && existing?.startedAt != null
              ? existing.startedAt
              : Date.now(),
          model: formatWorkerModelLabel(
            listed,
            reasoningLevel,
            thread !== undefined ? existing?.model : undefined,
          ),
          queued,
          ...(chain === undefined ? {} : { chain }),
        });
        finished.delete(workerId);
        await saveWorkers();
        // Owned past its run, so a later follow-up can prove it is ours.
        if (thread === undefined)
          await bb.storage.kv.set(`handoff:${workerId}`, sageId);
        publish();
        nudgeSidebar(bb);
        const headline =
          thread === undefined
            ? `Handed off to ${specialist} in thread ${workerId} (reference it to the user as @thread:${workerId}).`
            : formatFollowUpHeadline(specialist, workerId, delivery, mode ?? "queue");
        if (then !== undefined) {
          const stepsSummary = [specialist, ...then.map((s) => s.specialist)].join(
            " -> ",
          );
          const finalSpecialist = then[then.length - 1]!.specialist;
          return [
            headline,
            `Chain (${1 + then.length} steps): ${stepsSummary}. Each step starts automatically when the previous one finishes, passing its report forward.`,
            `Only the final report (starting "[${finalSpecialist}]") or any step failure will wake this chat. Do not wait for it or do its work meanwhile.`,
          ].join("\n");
        }
        return [
          headline,
          `Its report reaches this chat as a message starting "[${specialist}]". Do not wait for it or do its work meanwhile.`,
          `For follow-up work for ${specialist}, call sage_handoff again with \`thread: "${workerId}"\` (and \`mode: "steer"\` to redirect an active turn or \`mode: "queue"\` to wait for it to finish) so it keeps its context.`,
        ].join("\n");
      }),
  });
  bb.agents.registerTool({
    name: ACOLYTE_TOOL,
    description:
      "Open an acolyte: a sage under you, with your memory, focused on one part of your work. Only when the user asks for one.",
    instructions: ACOLYTE_PROMPT,
    presentation: {
      label: { pending: "Opening acolyte", completed: "Opened acolyte" },
    },
    parameters: z.object({
      name: nameInput.describe("A few words naming the acolyte"),
      focus: topicInput.describe("One line on the part of your work it covers"),
      brief: z
        .string()
        .trim()
        .min(1)
        .max(30_000)
        .optional()
        .describe(
          "Its first message, which it works on at once: the goal, what to leave out, and what to bring back. Leave out to let the user start it",
        ),
    }),
    execute: ({ name, focus, brief }, { threadId }) =>
      toolResult(async () => {
        const sage = await sageOfTurn(threadId);
        const turn = await bb.sdk.threads.get({ threadId });
        const acolyte = await openAcolyte(sage.id, name, focus, brief ?? null, {
          projectId: turn.projectId,
          environmentId: turn.environmentId ?? null,
        });
        return [
          `Opened the acolyte "${acolyte.name}" (acolyte ${acolyte.id})${brief === undefined ? "" : "; it is working on the brief"}.`,
          "The user reaches it from this chat. Leave its work to it; its summary may come back here if the user closes it.",
        ].join("\n");
      }),
  });
  bb.agents.registerTool({
    name: MESSAGE_TOOL,
    description:
      'Send a message to one of your open acolytes. It works on it in its own chat, and its reply reaches this chat as a message starting "[acolyte". Never wait for it. Give messages whose replies you will weigh together the same round.',
    presentation: {
      label: { pending: "Messaging acolyte", completed: "Messaged acolyte" },
    },
    parameters: z.object({
      acolyte: z
        .string()
        .trim()
        .min(1)
        .describe("The acolyte's id or name, as listed after the view"),
      message: z
        .string()
        .trim()
        .min(1)
        .max(30_000)
        .describe(
          "What to do or answer, and what to send back. It has your memory, so refer to the chat freely.",
        ),
      round: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe(
          "A short name for a round of independent questions to several acolytes; each reply then says who the round is still waiting on",
        ),
    }),
    execute: ({ acolyte: which, message, round }, { threadId }) =>
      toolResult(async () => {
        const sage = await sageOfTurn(threadId);
        const key = which.toLowerCase();
        const acolyte = sages.find(
          (each) =>
            each.parentId === sage.id &&
            each.archivedAt === null &&
            (each.id === which || each.name.toLowerCase() === key),
        );
        if (acolyte === undefined)
          throw new Error(
            `${sage.name} has no open acolyte "${which}"; your acolytes are listed after the view`,
          );
        if (acolyte.defaults === null) {
          // An acolyte that has never run works where its lead's turn does.
          const turn = await bb.sdk.threads.get({ threadId });
          await updateSage(acolyte.id, {
            defaults: {
              ...sage.defaults,
              projectId: turn.projectId,
              ...(turn.environmentId
                ? {
                    environment: {
                      type: "reuse",
                      environmentId: turn.environmentId,
                    },
                  }
                : {}),
            },
          });
        }
        await serial(acolyte.id, () =>
          deliver(
            acolyte.id,
            threadId,
            `Message from ${sage.name}`,
            `[acolyte of ${sage.name}] message:\n\n${message}`,
            "acolyte",
          ),
        );
        // Its reply comes back like a specialist's report, when the turn
        // the message started or joined goes idle.
        const turn = findSage(acolyte.id).threadId;
        let joined: Awaited<ReturnType<typeof joinRound>> | null = null;
        if (turn !== null) {
          if (round !== undefined)
            joined = await joinRound(sage.id, round, acolyte.name);
          workers.set(turn, {
            sageId: sage.id,
            specialist: `acolyte ${acolyte.name}`,
            ...(joined === null
              ? {}
              : { round: { key: joined.key, acolyte: acolyte.name } }),
          });
          await saveWorkers();
        }
        return [
          `Sent to "${acolyte.name}" (acolyte ${acolyte.id}). Its reply reaches this chat as a message starting "[acolyte ${acolyte.name}]". Do not wait for it or do its work meanwhile.`,
          ...(joined === null
            ? []
            : [
                `Round "${round}" is waiting on ${nameList(joined.round.pending)}.`,
              ]),
        ].join("\n");
      }),
  });
  bb.agents.registerTool({
    name: ENVOY_TOOL,
    description:
      "Start an Envoy: a bounded task run by an agent in a chat of its own, which opens lanes (visible threads in fresh worktrees, one per repo or PR) that open draft PRs. Only when the user or your instructions call for one.",
    instructions: ENVOY_PROMPT,
    presentation: {
      label: { pending: "Starting Envoy", completed: "Started Envoy" },
    },
    parameters: z.object({
      task: z
        .string()
        .trim()
        .min(1)
        .max(100_000)
        .describe(
          "The directive. It sees none of this chat: the goal, relevant paths and facts, constraints, how to verify it, and what done looks like. Its first line names the task unless name is given. Leave out any return route or thread id for reaching you: reporting back is built in, and your turn threads are short-lived.",
        ),
      project: z
        .string()
        .trim()
        .optional()
        .describe(
          "The project most of the work is in, by id or name; this turn's project when left out",
        ),
      name: z
        .string()
        .trim()
        .max(80)
        .optional()
        .describe(
          "A few words naming the task. Leave out the issue key: the issue link is shown beside the name",
        ),
      issueUrl: z.string().trim().max(2000).optional().describe("A full https issue link"),
      requestId: z
        .string()
        .trim()
        .max(100)
        .optional()
        .describe("Reuse to make a retried call return the same Envoy"),
    }),
    execute: ({ task, project, name, issueUrl, requestId }, { threadId }) =>
      toolResult(async () => {
        const projectId = project
          ? (await resolveProject(project)).id
          : (await bb.sdk.threads.get({ threadId })).projectId;
        const sage = await sageOfTurn(threadId);
        const envoy = await envoys.createTask({
          reportTo: { sageId: sage.id, name: sage.name },
          task,
          projectId,
          name,
          issueUrl,
          requestId,
        });
        return [
          `Envoy "${envoy.name}" (${envoy.id}): creation ${envoy.creation}${envoy.error ? ` — ${envoy.error}` : ""}.`,
          envoy.chatId !== null
            ? `It has its own chat, where it opens lanes (threads in fresh worktrees) for the work. When it is blocked or needs a decision and the user isn't working with it directly, it reports to this chat with a message starting "[Envoy ${envoy.name}]"; answer with bb sages envoy tell ${envoy.id} "<message>". Never wait for it. Manage it with bb sages envoy show|park|resume|complete|cancel ${envoy.id}.`
            : envoy.threadId === null
            ? `No thread yet; check it with bb sages envoy show ${envoy.id}, and recover with bb sages envoy recover ${envoy.id}.`
            : `Its thread: @thread:${envoy.threadId}. When it is blocked or needs a decision and the user isn't working with it directly, it reports to this chat with a message starting "[Envoy ${envoy.name}]"; answer with bb thread tell ${envoy.threadId}. Never wait for it. Manage it with bb sages envoy show|park|resume|complete|cancel ${envoy.id}.`,
        ].join("\n");
      }),
  });
  bb.agents.registerTool({
    name: BRIEFING_TOOL,
    description:
      "Create or update a structured inline Briefing card in this chat. Pass id to update an existing briefing in place and pull it to the bottom, rolling prior updates into its history.",
    instructions: BRIEFING_PROMPT,
    presentation: {
      label: { pending: "Updating briefing", completed: "Updated briefing" },
    },
    parameters: briefingToolInputSchema,
    execute: (input, { threadId }) =>
      toolResult(async () => {
        const sage = await sageOfTurn(threadId);
        return serial(sage.id, async () => {
          await drain(sage.id).catch(() => {});
          const current = findSage(sage.id);
          const existing =
            input.id !== undefined ? briefings.get(current.id, input.id) : null;
          const resolvedMedia =
            input.media !== undefined
              ? await briefingMedia.ingest(
                  current.id,
                  input.media,
                  existing?.data.media ?? [],
                )
              : undefined;
          const { briefing, created } = briefings.upsert({
            sageId: current.id,
            input,
            media: resolvedMedia,
            turnStart: current.turnStart,
            messageCount: chatOf(current.id).stats().messages,
          });
          const activeIds = turnBriefings.get(current.id) ?? [];
          if (!activeIds.includes(briefing.id)) {
            activeIds.push(briefing.id);
            turnBriefings.set(current.id, activeIds);
          }
          publish();
          return formatBriefingReceipt(briefing, created);
        });
      }),
  });
  /** The feedback inbox, while the one chosen in the settings is an open sage or acolyte. */
  const activeFeedbackTarget = () =>
    feedbackTarget(sages, preferences.feedbackTargetSageId);
  /** Who is calling report_feedback; every lookup is best-effort. */
  async function feedbackCaller(threadId: string, projectId: string): Promise<FeedbackCaller> {
    const quiet = <T,>(work: () => Promise<T>) => work().catch(() => null);
    const [thread, project, turnOf] = await Promise.all([
      quiet(() => bb.sdk.threads.get({ threadId })),
      quiet(() => bb.sdk.projects.get({ projectId })),
      quiet(() => sageOfTurn(threadId)),
    ]);
    const caller: FeedbackCaller = {
      threadId,
      role: null,
      title: thread?.title ?? null,
      project: project?.name ?? null,
      provider: thread?.providerId ?? null,
    };
    const chatEnvoy = turnOf?.envoyId ? envoys.get(turnOf.envoyId) : null;
    if (chatEnvoy) return { ...caller, role: "envoy", envoy: chatEnvoy.name, title: null };
    const own = envoys.ofThread(threadId);
    if (own) return { ...caller, role: "lane", envoy: own.envoy.name, lane: own.lane?.name ?? null };
    if (thread?.originPluginId !== "specialists") return caller;
    const metadata = await quiet(() =>
      bb.sdk.threads.experimental_listPluginMetadata({ pluginId: "specialists", threadIds: [threadId] }),
    );
    const name = metadata?.threads[0]?.metadata.specialist;
    // The lane or Envoy it works for, when one handed it the work.
    const parentId = thread.parentThreadId;
    const parent = parentId ? envoys.ofThread(parentId) : null;
    const parentTurn = parentId && !parent ? await quiet(() => sageOfTurn(parentId)) : null;
    const parentEnvoy = parentTurn?.envoyId ? envoys.get(parentTurn.envoyId) : null;
    return {
      ...caller,
      role: "specialist",
      specialist: typeof name === "string" ? name : null,
      envoy: parent?.envoy.name ?? parentEnvoy?.name ?? null,
      lane: parent?.lane?.name ?? null,
    };
  }
  bb.agents.registerTool({
    name: FEEDBACK_TOOL,
    description: FEEDBACK_DESCRIPTION,
    instructions: FEEDBACK_INSTRUCTIONS,
    presentation: {
      label: { pending: "Reporting feedback", completed: "Reported feedback" },
    },
    parameters: feedbackParameters,
    execute: (input, { threadId, projectId }) =>
      toolResult(async () => {
        const unavailable = () =>
          new Error("No feedback inbox is configured; continue your task without reporting.");
        if (activeFeedbackTarget() === null) throw unavailable();
        const entry = formatFeedback(input, await feedbackCaller(threadId, projectId));
        // Re-read under the inbox's lock: it may have been closed or removed meanwhile.
        const target = activeFeedbackTarget();
        if (target === null) throw unavailable();
        await serial(target.id, async () => {
          if (activeFeedbackTarget()?.id !== target.id) throw unavailable();
          // Silent: logged for the sage's next turn, with an unread dot for
          // the user, and no turn started. An open chat marks itself seen.
          chatOf(target.id).append("work", entry);
          await updateSage(target.id, { unread: true });
        });
        return `Logged to "${target.name}" feedback inbox. Continue your task.`;
      }),
  });
  /** The configured system auditor for a project, if still an open non-Envoy sage/acolyte. */
  const activeSystemIssueTarget = (projectId: string | null) =>
    systemIssueTarget(sages, preferences.systemIssueTargetsByProject, projectId);
  /** Who is calling report_system_issue; every lookup is best-effort. */
  async function systemIssueCaller(
    threadId: string,
    projectId: string,
  ): Promise<{ caller: SystemIssueCaller; turnOf: Sage | null }> {
    const quiet = <T,>(work: () => Promise<T>) => work().catch(() => null);
    const [thread, project, turnOf] = await Promise.all([
      quiet(() => bb.sdk.threads.get({ threadId })),
      quiet(() => bb.sdk.projects.get({ projectId })),
      quiet(() => sageOfTurn(threadId)),
    ]);
    const base: SystemIssueCaller = {
      threadId,
      role: "thread",
      title: thread?.title ?? null,
      project: project?.name ?? null,
      provider: thread?.providerId ?? null,
    };
    if (turnOf) {
      const chatEnvoy = turnOf.envoyId ? envoys.get(turnOf.envoyId) : null;
      if (chatEnvoy) {
        return {
          caller: { ...base, role: "envoy", envoy: chatEnvoy.name, title: null },
          turnOf,
        };
      }
      return {
        caller: {
          ...base,
          role: turnOf.parentId === null ? "sage" : "acolyte",
          sageName: turnOf.name,
        },
        turnOf,
      };
    }
    const own = envoys.ofThread(threadId);
    if (own) {
      return {
        caller: {
          ...base,
          role: "lane",
          envoy: own.envoy.name,
          lane: own.lane?.name ?? null,
        },
        turnOf: null,
      };
    }
    if (thread?.originPluginId !== "specialists") {
      return { caller: base, turnOf: null };
    }
    const metadata = await quiet(() =>
      bb.sdk.threads.experimental_listPluginMetadata({
        pluginId: "specialists",
        threadIds: [threadId],
      }),
    );
    const name = metadata?.threads[0]?.metadata.specialist;
    const parentId = thread.parentThreadId;
    const parent = parentId ? envoys.ofThread(parentId) : null;
    const parentTurn =
      parentId && !parent ? await quiet(() => sageOfTurn(parentId)) : null;
    const parentEnvoy = parentTurn?.envoyId
      ? envoys.get(parentTurn.envoyId)
      : null;
    return {
      caller: {
        ...base,
        role: "specialist",
        specialist: typeof name === "string" ? name : null,
        envoy: parent?.envoy.name ?? parentEnvoy?.name ?? null,
        lane: parent?.lane?.name ?? null,
      },
      turnOf: null,
    };
  }
  bb.agents.registerTool({
    name: SYSTEM_ISSUE_TOOL,
    description: SYSTEM_ISSUE_DESCRIPTION,
    instructions: SYSTEM_ISSUE_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Reporting system issue",
        completed: "Reported system issue",
      },
    },
    parameters: systemIssueParameters,
    execute: (input, { threadId, projectId }) =>
      toolResult(async () => {
        const unavailable = () =>
          new Error(
            "No system auditor is configured for this project; continue your task without reporting.",
          );
        const { caller, turnOf } = await systemIssueCaller(threadId, projectId);
        const effectiveProjectId = projectId || turnOf?.projectId || null;
        const initialTarget = activeSystemIssueTarget(effectiveProjectId);
        if (initialTarget === null) throw unavailable();
        if (turnOf?.id === initialTarget.id) {
          throw new Error(
            `You are "${initialTarget.name}", the configured system auditor for this project; do not report issues to yourself.`,
          );
        }
        const entry = formatSystemIssue(input, caller);
        const notice = formatSystemIssueNotice(input);
        let delivered = true;
        let fallbackError: string | null = null;
        await serial(initialTarget.id, async () => {
          const target = activeSystemIssueTarget(effectiveProjectId);
          if (target?.id !== initialTarget.id) throw unavailable();
          try {
            await deliver(target.id, threadId, notice, entry, "work");
          } catch (cause) {
            delivered = false;
            fallbackError = errorText(cause);
            bb.log.warn(
              `could not actively deliver system issue to ${target.name}: ${fallbackError}`,
            );
            chatOf(target.id).append("work", entry);
            await updateSage(target.id, { unread: true });
          }
        });
        return delivered
          ? `Sent system issue report to "${initialTarget.name}" for triage. Continue your task.`
          : `Logged system issue report to "${initialTarget.name}" (could not wake it immediately: ${fallbackError}). Continue your task.`;
      }),
  });
  bb.agents.registerTool({
    name: WATCH_TOOL,
    description: WATCH_DESCRIPTION,
    instructions: WATCH_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Updating watcher",
        completed: "Updated watcher",
      },
    },
    parameters: watchToolParameters,
    execute: (input, { threadId }) =>
      toolResult(async () => {
        const sage = await sageOfTurn(threadId);
        if (sage === null) {
          throw new Error("sage_watch can only be used inside a sage or acolyte turn.");
        }
        const updated = await setSageWatch(sage.id, {
          active: input.action === "start",
          persistent: input.persistent,
          notes: input.notes,
          scope: input.scope,
          armedBy: "sage",
          armingThreadId: threadId,
        });
        if (!updated.watch?.active) {
          return `Disarmed the trajectory watcher on "${updated.name}".`;
        }
        const scope = resolveWatchScope(updated.watch);
        const targetLabel =
          scope === "specialists"
            ? `specialists spawned by "${updated.name}"`
            : `"${updated.name}" and any specialists you spawn`;
        const mode = updated.watch.persistent
          ? "persistent (stays armed until stopped)"
          : "auto-disarm when this turn and all spawned specialists finish";
        const notesSuffix = updated.watch.notes
          ? ` Guardrails: "${updated.watch.notes}".`
          : "";
        return `Armed trajectory watcher on ${targetLabel} (${mode}).${notesSuffix} Off-the-rails issues will be flagged to the project's Systems Auditor.`;
      }),
  });
  // A thread is a sage's turn when its metadata names a sage. The metadata
  // is writable by any client; all it unlocks is reading that sage's chat.
  bb.agents.configure((context) => {
    if (context.pluginMetadata[SUMMARY_THREAD] === true)
      return { tools: [], skills: [] };
    const { sageId } = context.pluginMetadata;
    const sage = sages.find((candidate) => candidate.id === sageId);
    const feedbackOn = activeFeedbackTarget() !== null;
    const effectiveProjectId = context.project?.id ?? sage?.projectId ?? null;
    const systemAuditor = activeSystemIssueTarget(effectiveProjectId);
    const systemIssueOn =
      systemAuditor !== null && sage?.id !== systemAuditor.id;
    // Ordinary threads get the CLI skill so "create a sage/acolyte" finds it;
    // sage turns use their own tools instead.
    if (sage?.envoyId != null) {
      const envoy = envoys.get(sage.envoyId);
      return {
        tools: [
          ZOOM_TOOL,
          DATE_TOOL,
          BRIEFING_TOOL,
          LANE_TOOL,
          LANE_MESSAGE_TOOL,
          HANDOFF_TOOL,
          ...(envoy?.reportTo && sages.some((each) => each.id === envoy.reportTo!.sageId)
            ? [REPORT_TOOL]
            : []),
          ...(feedbackOn ? [FEEDBACK_TOOL] : []),
          ...(systemIssueOn ? [SYSTEM_ISSUE_TOOL] : []),
        ],
        skills: [],
        instructions: envoy ? envoys.chatInstructions(envoy.id) : "",
      };
    }
    if (sage === undefined) {
      const own = envoys.configure(context);
      // Envoy lanes (and older one-thread Envoys) and specialist threads may report.
      const eligible =
        envoys.ofContext(context) !== null || context.origin.pluginId === "specialists";
      return {
        ...own,
        tools: [
          ...own.tools,
          ...(eligible && feedbackOn ? [FEEDBACK_TOOL] : []),
          ...(systemIssueOn ? [SYSTEM_ISSUE_TOOL] : []),
        ],
        skills: ["sages"],
      };
    }
    return {
      tools: [
        ...(sage.parentId === null
          ? [
              ZOOM_TOOL,
              DATE_TOOL,
              BRIEFING_TOOL,
              HANDOFF_TOOL,
              ACOLYTE_TOOL,
              MESSAGE_TOOL,
              ENVOY_TOOL,
            ]
          : [ZOOM_TOOL, DATE_TOOL, BRIEFING_TOOL, HANDOFF_TOOL, ENVOY_TOOL]),
        ...(systemIssueOn ? [SYSTEM_ISSUE_TOOL, WATCH_TOOL] : []),
      ],
      skills: [],
      instructions: sageInstructions(sage),
    };
  });

  bb.onDispose(() => {
    watcherAbort.abort();
    watchStates.clear();
    if (publishTimer !== null) clearTimeout(publishTimer);
    for (const chat of chats.values()) chat.dispose();
  });

  // --- CLI ---

  const usage = [
    "Usage:",
    "  bb sages list [--json]",
    "  bb sages show <sage-id> [--json]",
    "  bb sages create <name> [--topic <text>] [--instructions <text> | --instructions-file <path>] [--project <project-id>] [--lead <sage-id>] [--provider <id>] [--model <name>] [--reasoning <level>] [--machine <host>] [--environment <env-id>] [--json]",
    "  bb sages edit <sage-id> [--name <text>] [--topic <text>] [--instructions <text> | --instructions-file <path>] [--envoy-instructions <text> | --envoy-instructions-file <path>] [--project <project-id|none>] [--json]",
    "  bb sages send <sage-id> (<message> | --message-file <path>) [--provider <id>] [--model <name>] [--reasoning <level>] [--machine <host>] [--environment <env-id>] [--json]",
    "  bb sages lead <sage-id> <lead-sage-id|none> [--json]",
    "  bb sages watch <sage-id> [--notes <text>] [--persistent] [--off] [--ack-thread <thread-id> [--note <text>]] [--json]",
    "  bb sages remove <sage-id> [--json]",
    ...ENVOY_USAGE.split("\n").slice(1),
  ].join("\n");
  async function resolveHostId(machine: string): Promise<string> {
    const query = machine.trim();
    const hosts = await bb.sdk.hosts.list();
    const byId = hosts.find((host) => host.id === query);
    if (byId !== undefined) return byId.id;
    const lower = query.toLowerCase();
    const byName = hosts.filter((host) => host.name.toLowerCase() === lower);
    if (byName.length === 1) return byName[0]!.id;
    if (byName.length > 1) {
      throw new Error(
        `Multiple machines match "${query}": ${byName.map((h) => `${h.name} (${h.id})`).join(", ")}. Pass the host id instead.`,
      );
    }
    const available = hosts.map((h) => `${h.name} (${h.id})`).join(", ");
    throw new Error(
      `No machine matching "${query}".${available ? ` Available: ${available}` : ""}`,
    );
  }
  async function resolveTurnDefaultsForSage(
    sage: Sage,
    overrides?: TurnExecutionOverrides,
  ): Promise<Record<string, unknown>> {
    const parent = sage.parentId === null ? null : findSage(sage.parentId);
    const parentProjectId =
      parent === null
        ? null
        : (parent.projectId ??
          (typeof parent.defaults?.projectId === "string"
            ? parent.defaults.projectId
            : null));
    const existingProjectId =
      typeof sage.defaults?.projectId === "string"
        ? sage.defaults.projectId
        : null;
    const targetProjectId =
      existingProjectId ?? sage.projectId ?? parentProjectId;
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const project =
      targetProjectId !== null
        ? projects.find((each) => each.id === targetProjectId)
        : projects.find((each) => each.kind === "personal");
    if (project === undefined) {
      throw new Error(
        targetProjectId !== null
          ? `No project with id ${targetProjectId}. Run "bb project list" to see ids.`
          : `${sage.name} has no project and bb has no personal project to fall back to.`,
      );
    }
    return buildTurnDefaults({
      existingDefaults: sage.defaults,
      parentDefaults: parent?.defaults ?? null,
      project: {
        id: project.id,
        kind: project.kind,
        defaultExecutionOptions:
          (
            project as {
              defaultExecutionOptions?: ProjectDefaultsInfo["defaultExecutionOptions"];
            }
          ).defaultExecutionOptions ?? null,
      },
      overrides,
    });
  }
  async function parseExecutionOverrides(
    flags: Record<string, string>,
  ): Promise<TurnExecutionOverrides | undefined> {
    const hasAny =
      flags.provider !== undefined ||
      flags.model !== undefined ||
      flags.reasoning !== undefined ||
      flags.machine !== undefined ||
      flags.environment !== undefined;
    if (!hasAny) return undefined;
    if (flags.machine !== undefined && flags.environment !== undefined) {
      throw new Error("Cannot combine --machine and --environment.");
    }
    const hostId =
      flags.machine === undefined
        ? undefined
        : await resolveHostId(flags.machine);
    if (flags.environment !== undefined) {
      await bb.sdk.environments.get({ environmentId: flags.environment });
    }
    return {
      ...(flags.provider === undefined ? {} : { providerId: flags.provider }),
      ...(flags.model === undefined ? {} : { model: flags.model }),
      ...(flags.reasoning === undefined
        ? {}
        : { reasoningLevel: flags.reasoning }),
      ...(hostId === undefined ? {} : { hostId }),
      ...(flags.environment === undefined
        ? {}
        : { environmentId: flags.environment }),
    };
  }
  async function readText(path: string, cwd: string | undefined) {
    // Plugin commands run in the bb daemon, so the caller's stdin never
    // reaches them; `-` would otherwise read a file literally named "-".
    if (path === "-") {
      throw new Error(
        "bb can't pass multi-line stdin to a plugin command; write the text to a file and pass its path",
      );
    }
    return readFile(resolve(cwd ?? process.cwd(), path), "utf8");
  }
  function formatSage(sage: Sage): string {
    const topic = sage.topic === "" ? "" : `  — ${sage.topic}`;
    return `${sage.id}  ${sage.name}${topic}`;
  }
  bb.cli.register({
    name: "sages",
    summary: "Manage sages: tuned chats bound to a topic or project",
    commands: [
      { name: "envoy", summary: "Create and manage task workspaces (Envoys)", usage: ENVOY_USAGE },
      { name: "list", summary: "List sages", usage: "bb sages list [--json]" },
      {
        name: "show",
        summary: "Show one sage, its instructions, and the size of its chat",
        usage: "bb sages show <sage-id> [--json]",
      },
      {
        name: "create",
        summary: "Create a sage",
        usage:
          "bb sages create <name> [--topic <text>] [--instructions <text> | --instructions-file <path>] [--project <project-id>] [--lead <sage-id>] [--provider <id>] [--model <name>] [--reasoning <level>] [--machine <host>] [--environment <env-id>] [--json]",
      },
      {
        name: "edit",
        summary:
          "Change a sage's name, topic, instructions, Envoy instructions or project",
        usage:
          "bb sages edit <sage-id> [--name <text>] [--topic <text>] [--instructions <text> | --instructions-file <path>] [--envoy-instructions <text> | --envoy-instructions-file <path>] [--project <project-id|none>] [--json]",
      },
      {
        name: "send",
        summary:
          "Send a sage a message: a fresh turn, or into the running one. Falls back to project/global defaults on a new sage. From an agent's thread, it says which thread sent it",
        usage:
          "bb sages send <sage-id> (<message> | --message-file <path>) [--provider <id>] [--model <name>] [--reasoning <level>] [--machine <host>] [--environment <env-id>] [--json]",
      },
      {
        name: "lead",
        summary:
          "Make a sage an acolyte of a lead sage, or with none, its own lead",
        usage: "bb sages lead <sage-id> <lead-sage-id|none> [--json]",
      },
      {
        name: "remove",
        summary: "Delete a sage and its whole chat",
        usage: "bb sages remove <sage-id> [--json]",
      },
      {
        name: "system-auditor",
        summary:
          "Configure per-project targets for the report_system_issue tool",
        usage:
          "bb sages system-auditor [list | set <project-id> <sage-id> | clear <project-id>] [--json]",
      },
      {
        name: "watch",
        summary:
          "Arm, disarm, or acknowledge a thread on the opt-in trajectory watcher",
        usage:
          "bb sages watch <sage-id> [--notes <text>] [--scope specialists|all] [--persistent] [--off] [--ack-thread <thread-id> [--note <text>]] [--json]",
      },
    ],
    async run(argv, ctx) {
      if (argv[0] === "envoy") return envoys.runCli(argv.slice(1), ctx);
      const flags: Record<string, string> = {};
      const boolFlags = new Set<string>();
      const args: string[] = [];
      let json = false;
      for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        if (arg === "--json") json = true;
        else if (arg === "--persistent" || arg === "--off") {
          boolFlags.add(arg.slice(2));
        } else if (
          arg === "--topic" ||
          arg === "--instructions" ||
          arg === "--project" ||
          arg === "--lead" ||
          arg === "--name" ||
          arg === "--notes" ||
          arg === "--note" ||
          arg === "--scope" ||
          arg === "--ack-thread" ||
          arg === "--instructions-file" ||
          arg === "--envoy-instructions" ||
          arg === "--envoy-instructions-file" ||
          arg === "--message-file" ||
          arg === "--provider" ||
          arg === "--model" ||
          arg === "--reasoning" ||
          arg === "--machine" ||
          arg === "--environment"
        ) {
          const value = argv[(index += 1)];
          if (value === undefined) return { exitCode: 1, stderr: usage };
          flags[arg.slice(2)] = value;
        } else args.push(arg);
      }
      const [command, ...rest] = args;
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value) : text,
      });
      const sageId = rest[0];
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
            return { exitCode: 0, stdout: usage };
          case "list": {
            const open = sages.filter((sage) => sage.archivedAt === null);
            return reply(
              open,
              open.length === 0
                ? "No sages."
                : open
                    .filter((sage) => sage.parentId === null)
                    .flatMap((sage) => [
                      formatSage(sage),
                      ...open
                        .filter((acolyte) => acolyte.parentId === sage.id)
                        .map((acolyte) => `  ↳ ${formatSage(acolyte)}`),
                    ])
                    .join("\n"),
            );
          }
          case "show": {
            if (sageId === undefined || rest.length !== 1) break;
            const sage = findSage(sageId);
            const stats = chatOf(sageId).stats();
            return reply(
              { ...sage, stats },
              [
                formatSage(sage),
                sage.projectId === null ? null : `project: ${sage.projectId}`,
                sage.parentId === null
                  ? null
                  : `acolyte of: ${findSage(sage.parentId).name} (${sage.parentId})`,
                `chat: ${stats.messages} messages, view ${stats.viewBytes} bytes, ${stats.pending} to summarize${sage.running ? ", working" : ""}`,
                sage.instructions === "" ? null : `\n${sage.instructions}`,
                sage.envoyInstructions === ""
                  ? null
                  : `\nEnvoy instructions:\n${sage.envoyInstructions}`,
              ]
                .filter((line) => line !== null)
                .join("\n"),
            );
          }
          case "create": {
            if (
              flags.instructions !== undefined &&
              flags["instructions-file"] !== undefined
            ) {
              break;
            }
            const instructions =
              flags["instructions-file"] === undefined
                ? flags.instructions
                : await readText(flags["instructions-file"], ctx.cwd);
            const input = rpcContract.sages_create.input.safeParse({
              name: rest.join(" "),
              topic: flags.topic,
              projectId: flags.project ?? null,
              parentId: flags.lead ?? null,
              instructions,
            });
            if (!input.success) {
              return {
                exitCode: 1,
                stderr: `${z.prettifyError(input.error)}\n${usage}`,
              };
            }
            const overrides = await parseExecutionOverrides(flags);
            const { projectId } = input.data;
            if (projectId !== null) {
              const projects = await bb.sdk.projects.list();
              if (!projects.some((project) => project.id === projectId)) {
                return {
                  exitCode: 1,
                  stderr: `No project with id ${projectId}. Run "bb project list" to see ids.`,
                };
              }
            }
            let sage = await createUnder(input.data);
            if (overrides !== undefined) {
              const defaults = await resolveTurnDefaultsForSage(
                sage,
                overrides,
              );
              sage = await updateSage(sage.id, { defaults });
            }
            return reply(sage, `Created ${formatSage(sage)}`);
          }
          case "edit": {
            if (sageId === undefined || rest.length !== 1) break;
            if (
              flags.instructions !== undefined &&
              flags["instructions-file"] !== undefined
            ) {
              break;
            }
            const instructions =
              flags["instructions-file"] === undefined
                ? flags.instructions
                : await readText(flags["instructions-file"], ctx.cwd);
            if (
              flags["envoy-instructions"] !== undefined &&
              flags["envoy-instructions-file"] !== undefined
            ) {
              break;
            }
            const envoyInstructions =
              flags["envoy-instructions-file"] === undefined
                ? flags["envoy-instructions"]
                : await readText(flags["envoy-instructions-file"], ctx.cwd);
            const project = flags.project;
            const input = rpcContract.sages_update.input.safeParse({
              id: sageId,
              name: flags.name,
              topic: flags.topic,
              instructions,
              envoyInstructions,
              projectId: project === "none" ? null : project,
            });
            if (!input.success) {
              return {
                exitCode: 1,
                stderr: `${z.prettifyError(input.error)}\n${usage}`,
              };
            }
            const { id, ...patch } = input.data;
            if (Object.values(patch).every((value) => value === undefined)) {
              break;
            }
            findSage(id);
            if (typeof patch.projectId === "string") {
              const projects = await bb.sdk.projects.list();
              if (!projects.some((each) => each.id === patch.projectId)) {
                return {
                  exitCode: 1,
                  stderr: `No project with id ${patch.projectId}. Run "bb project list" to see ids.`,
                };
              }
            }
            const sage = await updateSage(id, patch);
            return reply(sage, `Updated ${formatSage(sage)}`);
          }
          case "send": {
            if (sageId === undefined) break;
            const file = flags["message-file"];
            if ((file === undefined) === (rest.length < 2)) break;
            const message = (
              file === undefined
                ? rest.slice(1).join(" ")
                : await readText(file, ctx.cwd)
            ).trim();
            if (message === "") {
              return { exitCode: 1, stderr: "The message is empty." };
            }
            const sage = findSage(sageId);
            const overrides = await parseExecutionOverrides(flags);
            const defaults =
              sage.defaults !== null && overrides === undefined
                ? sage.defaults
                : await resolveTurnDefaultsForSage(sage, overrides);
            // An agent's message says where it came from, so the sage can
            // answer it with bb thread tell instead of mistaking it for the user's.
            const text =
              ctx.threadId === undefined
                ? message
                : `[bb message from thread:${ctx.threadId}] ${message}`;
            await serial(sageId, () =>
              send(
                sageId,
                turnRequestSchema.parse({
                  ...defaults,
                  input: [{ type: "text", text, mentions: [] }],
                }),
              ),
            );
            return reply(
              { sent: true, id: sageId },
              `Sent to ${sage.name}. Its reply stays in its own chat.`,
            );
          }
          case "lead": {
            const [, lead] = rest;
            if (sageId === undefined || lead === undefined || rest.length !== 2)
              break;
            await moveSage(sageId, lead === "none" ? null : lead);
            const sage = findSage(sageId);
            return reply(
              sage,
              lead === "none"
                ? `${sage.name} is its own lead`
                : `${sage.name} is now an acolyte of ${findSage(lead).name}`,
            );
          }
          case "remove": {
            if (sageId === undefined || rest.length !== 1) break;
            findSage(sageId);
            await removeSage(sageId);
            return reply({ removed: true, id: sageId }, `Removed ${sageId}`);
          }
          case "system-auditor": {
            const sub = rest[0] ?? "list";
            if (sub === "list" && rest.length <= 1) {
              const projects = await bb.sdk.projects.list({ includePersonal: false });
              const entries = Object.entries(preferences.systemIssueTargetsByProject).map(
                ([projectId, targetId]) => {
                  const project = projects.find((each) => each.id === projectId);
                  const target = sages.find((each) => each.id === targetId);
                  return {
                    projectId,
                    projectName: project?.name ?? null,
                    sageId: targetId,
                    sageName: target?.name ?? null,
                    active:
                      target !== undefined &&
                      target.envoyId === null &&
                      target.archivedAt === null,
                  };
                },
              );
              return reply(
                entries,
                entries.length === 0
                  ? "No project system auditors configured."
                  : entries
                      .map(
                        (entry) =>
                          `${entry.projectName ?? entry.projectId} (${entry.projectId}) -> ${entry.sageName ?? entry.sageId} (${entry.sageId})${entry.active ? "" : " [inactive]"}`,
                      )
                      .join("\n"),
              );
            }
            if (sub === "set" && rest.length === 3) {
              const [, projectId, targetId] = rest;
              if (!projectId || !targetId) break;
              const projects = await bb.sdk.projects.list({ includePersonal: false });
              const project = projects.find((each) => each.id === projectId);
              if (!project) {
                return {
                  exitCode: 1,
                  stderr: `No project with id ${projectId}. Run "bb project list" to see ids.`,
                };
              }
              const target = findSage(targetId);
              if (target.envoyId !== null || target.archivedAt !== null) {
                return {
                  exitCode: 1,
                  stderr: `"${target.name}" must be an open sage or acolyte (not an Envoy or archived).`,
                };
              }
              const nextMap = {
                ...preferences.systemIssueTargetsByProject,
                [projectId]: targetId,
              };
              const next = preferencesSchema.parse({
                ...preferences,
                systemIssueTargetsByProject: nextMap,
              });
              await bb.storage.kv.set("preferences", next);
              preferences = next;
              return reply(
                { projectId, sageId: targetId, preferences },
                `Set system auditor for ${project.name} (${projectId}) to ${target.name} (${targetId}).`,
              );
            }
            if (sub === "clear" && rest.length === 2) {
              const [, projectId] = rest;
              if (!projectId) break;
              const nextMap = { ...preferences.systemIssueTargetsByProject };
              const existed = projectId in nextMap;
              delete nextMap[projectId];
              const next = preferencesSchema.parse({
                ...preferences,
                systemIssueTargetsByProject: nextMap,
              });
              await bb.storage.kv.set("preferences", next);
              preferences = next;
              return reply(
                { cleared: existed, projectId, preferences },
                existed
                  ? `Cleared system auditor for ${projectId}.`
                  : `No system auditor was configured for ${projectId}.`,
              );
            }
            break;
          }
          case "watch": {
            const [id] = rest;
            if (!id || rest.length !== 1) break;
            if (flags["ack-thread"]) {
              const acked = ackWatchThreadForSage(
                id,
                flags["ack-thread"],
                flags.note ?? flags.notes,
              );
              return reply(
                {
                  acknowledged: true,
                  sageId: acked.sage.id,
                  threadId: acked.threadId,
                  note: acked.note,
                },
                `Acknowledged watcher state for ${acked.threadId} on ${acked.sage.name} (${acked.sage.id})${acked.note ? ` — ${acked.note}` : ""}.`,
              );
            }
            const active = !boolFlags.has("off");
            const scope =
              flags.scope !== undefined
                ? watchScopeSchema.parse(flags.scope)
                : undefined;
            const updated = await setSageWatch(id, {
              active,
              persistent: boolFlags.has("persistent") ? true : undefined,
              notes: flags.notes,
              scope,
              armedBy: "user",
            });
            const scopeTag =
              updated.watch?.active &&
              resolveWatchScope(updated.watch) === "specialists"
                ? " [specialists]"
                : "";
            return reply(
              { sage: updated },
              updated.watch?.active
                ? `Watching ${updated.name} (${updated.id})${updated.watch.persistent ? " [persistent]" : " [auto-disarm]"}${scopeTag}${updated.watch.notes ? ` — ${updated.watch.notes}` : ""}.`
                : `Stopped watching ${updated.name} (${updated.id}).`,
            );
          }
        }
      } catch (cause) {
        const text = errorText(cause);
        return {
          exitCode: 1,
          stderr: text.startsWith("No sage with id")
            ? `${text}. Run "bb sages list" to see ids.`
            : `${text}.`,
        };
      }
      return { exitCode: 1, stderr: usage };
    },
  });
}

/**
 * Checks descending thread events (`turn/completed`, `system/operation`) to
 * see whether the latest completed turn switched environment directories via
 * `update_environment_directory` into `environmentId`.
 */
export function hasEnvironmentDirectorySwitchInLatestTurn(
  events: ReadonlyArray<{
    type: string;
    scope: { kind: string; turnId?: string };
    data: unknown;
  }>,
  environmentId: string | null,
): boolean {
  const completed = events.find(
    (event) =>
      event.type === "turn/completed" &&
      event.scope.kind === "turn" &&
      typeof event.scope.turnId === "string",
  );
  if (completed === undefined) return false;
  const turnId = completed.scope.turnId;
  return events.some((event) => {
    if (
      event.type !== "system/operation" ||
      event.scope.kind !== "turn" ||
      event.scope.turnId !== turnId
    ) {
      return false;
    }
    const data = event.data as
      | {
          operation?: unknown;
          status?: unknown;
          metadata?: { nextEnvironmentId?: unknown };
        }
      | null
      | undefined;
    if (
      data?.operation !== "environment_directory_update" ||
      data?.status !== "completed"
    ) {
      return false;
    }
    const nextEnvironmentId = data.metadata?.nextEnvironmentId;
    return (
      typeof nextEnvironmentId === "string" &&
      (environmentId === null || environmentId === nextEnvironmentId)
    );
  });
}

export interface ParsedStoredSages {
  sages: Sage[];
  /** Raw entries that failed validation even after repair, preserved on writes so they are never silently dropped. */
  skippedRaw: unknown[];
  /** True when KV contained a non-null, non-array value (refuse writes rather than clobbering it). */
  corruptedRoot: boolean;
}

export function parseStoredSages(
  raw: unknown,
  log?: { warn(message: string): void; error(message: string): void },
): ParsedStoredSages {
  if (raw === undefined || raw === null) {
    return { sages: [], skippedRaw: [], corruptedRoot: false };
  }
  if (!Array.isArray(raw)) {
    log?.error(
      `stored sages KV value is not an array (${typeof raw}); refusing to overwrite stored data`,
    );
    return { sages: [], skippedRaw: [], corruptedRoot: true };
  }
  const sages: Sage[] = [];
  const skippedRaw: unknown[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const parsed = sageSchema.safeParse(entry);
    if (parsed.success) {
      sages.push(parsed.data);
      continue;
    }
    // Attempt safe repair for oversized watch.notes before skipping an entry.
    if (entry && typeof entry === "object") {
      const rec = entry as Record<string, unknown>;
      const watch = rec.watch;
      if (
        watch &&
        typeof watch === "object" &&
        typeof (watch as Record<string, unknown>).notes === "string" &&
        ((watch as Record<string, unknown>).notes as string).length >
          WATCH_NOTES_MAX_CHARS
      ) {
        const repaired = {
          ...rec,
          watch: {
            ...(watch as Record<string, unknown>),
            notes: ((watch as Record<string, unknown>).notes as string).slice(
              0,
              WATCH_NOTES_MAX_CHARS,
            ),
          },
        };
        const reparsed = sageSchema.safeParse(repaired);
        if (reparsed.success) {
          log?.warn(
            `repaired stored sage ${reparsed.data.id} (index ${index}) with oversized watch.notes`,
          );
          sages.push(reparsed.data);
          continue;
        }
      }
    }
    const id =
      entry &&
      typeof entry === "object" &&
      typeof (entry as { id?: unknown }).id === "string"
        ? (entry as { id: string }).id
        : "unknown";
    log?.error(
      `preserving invalid stored sage record ${id} (index ${index}): ${parsed.error.message}`,
    );
    skippedRaw.push(entry);
  }
  return { sages, skippedRaw, corruptedRoot: false };
}

export const MAX_CHAIN_STEPS = 10;
const MAX_CHAIN_REPORT_CHARS = 60_000;

export const handoffChainStepSchema = z.object({
  specialist: z
    .string()
    .trim()
    .min(1)
    .describe("The specialist's name for this step"),
  task: z
    .string()
    .trim()
    .min(1)
    .max(100_000)
    .describe(
      "A self-contained brief for this step. The prior step's final report and thread id are appended automatically when this step starts.",
    ),
  project: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional project id or name for this step; defaults to the previous step's workspace.",
    ),
  reasoningLevel: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Optional per-step reasoning level override; omit to use the specialist's default.",
    ),
});
export type HandoffChainStep = z.infer<typeof handoffChainStepSchema>;

export interface CompletedChainStep {
  specialist: string;
  threadId: string;
  step: number;
}

export interface WorkerChain {
  /** 1-based index of the currently running step. */
  step: number;
  /** Total steps in the chain (initial step + all `then` steps). */
  total: number;
  /** Remaining steps to run after the current step succeeds. */
  remaining: HandoffChainStep[];
  /** Steps already completed before the current step. */
  completed: CompletedChainStep[];
  /** Default workspace for subsequent steps that omit `project`. */
  projectId: string;
  environmentId: string | null;
  /** Label passed as `requestedBy` to `specialists_handoff`. */
  requestedBy: string;
}

export function formatChainStepTask(args: {
  step: number;
  total: number;
  task: string;
  previousSpecialist: string;
  previousThreadId: string;
  previousReport: string;
  priorSteps?: CompletedChainStep[];
}): string {
  const report =
    args.previousReport.length > MAX_CHAIN_REPORT_CHARS
      ? `${args.previousReport.slice(0, MAX_CHAIN_REPORT_CHARS)}\n\n[truncated ${args.previousReport.length - MAX_CHAIN_REPORT_CHARS} chars; full output is in thread ${args.previousThreadId}]`
      : args.previousReport;
  const earlier =
    args.priorSteps && args.priorSteps.length > 0
      ? `\nEarlier steps: ${args.priorSteps.map((s) => `${s.step}. ${s.specialist} (thread ${s.threadId})`).join(" -> ")}`
      : "";
  return [
    args.task,
    "",
    "---",
    `Chain handoff (step ${args.step} of ${args.total}):${earlier}`,
    `Previous step (${args.previousSpecialist}, thread ${args.previousThreadId}) completed with the following report:`,
    "",
    report || "(no text output)",
  ].join("\n");
}

function formatCompletedTrail(steps: CompletedChainStep[]): string {
  return steps
    .map((s) => `${s.step}. ${s.specialist} (thread ${s.threadId})`)
    .join("\n");
}

export function formatChainFinalReport(args: {
  specialist: string;
  threadId: string;
  output: string;
  step: number;
  total: number;
  completed: CompletedChainStep[];
}): string {
  const allSteps: CompletedChainStep[] = [
    ...args.completed,
    { specialist: args.specialist, threadId: args.threadId, step: args.step },
  ];
  return [
    `[${args.specialist}] report (thread ${args.threadId}, chain step ${args.step}/${args.total}):`,
    args.output,
    "",
    "Chain steps:",
    formatCompletedTrail(allSteps),
  ].join("\n");
}

export function formatChainFailureReport(args: {
  specialist: string;
  threadId: string;
  error: string;
  step: number;
  total: number;
  completed: CompletedChainStep[];
  skipped: string[];
}): string {
  const lines = [
    `[${args.specialist}] failed at chain step ${args.step}/${args.total} (thread ${args.threadId}): ${args.error}`,
  ];
  if (args.completed.length > 0) {
    lines.push("", "Completed steps:", formatCompletedTrail(args.completed));
  }
  if (args.skipped.length > 0) {
    lines.push(
      "",
      `Chain stopped; skipped remaining steps: ${args.skipped.join(" -> ")}.`,
    );
  }
  return lines.join("\n");
}

export function formatChainAdvanceErrorReport(args: {
  failedStep: number;
  total: number;
  nextSpecialist: string;
  error: string;
  previousSpecialist: string;
  previousThreadId: string;
  previousOutput: string;
  completed: CompletedChainStep[];
  skipped: string[];
}): string {
  const lines = [
    `[${args.nextSpecialist}] failed to start at chain step ${args.failedStep}/${args.total}: ${args.error}`,
  ];
  if (args.completed.length > 0) {
    lines.push("", "Completed steps:", formatCompletedTrail(args.completed));
  }
  if (args.skipped.length > 0) {
    lines.push(
      "",
      `Chain stopped; skipped remaining steps: ${args.skipped.join(" -> ")}.`,
    );
  }
  if (args.previousOutput) {
    lines.push(
      "",
      `Previous step report (${args.previousSpecialist}, thread ${args.previousThreadId}):`,
      args.previousOutput,
    );
  }
  return lines.join("\n");
}

export function validateSageHandoffOptions(options: {
  project?: string;
  lane?: string;
  thread?: string;
  mode?: string;
  reasoningLevel?: string;
  then?: readonly unknown[];
}): void {
  if (
    options.project !== undefined &&
    (options.lane !== undefined || options.thread !== undefined)
  ) {
    throw new Error(
      "A lane or follow-up thread already has its workspace: omit project, or omit lane and thread to start a new handoff in that project.",
    );
  }
  if (options.mode !== undefined && options.thread === undefined) {
    throw new Error(
      "Follow-up `mode` only applies when `thread` is provided. Omit `mode` to start a new handoff.",
    );
  }
  if (options.reasoningLevel !== undefined && options.thread !== undefined) {
    throw new Error(
      "`reasoningLevel` only applies to a new handoff thread and cannot be combined with `thread`. Omit `reasoningLevel` for follow-ups.",
    );
  }
  if (options.then !== undefined && options.lane !== undefined) {
    throw new Error(
      "Specialist chains (`then`) cannot be combined with `lane`. Omit `lane` to chain specialists directly under this chat.",
    );
  }
}

export function buildSpecialistsHandoffInput(args: {
  specialist: string;
  task: string;
  projectId: string;
  environmentId: string | null;
  requestedBy: string;
  parentThreadId?: string;
  thread?: string;
  mode?: "steer" | "queue";
  reasoningLevel?: string;
}) {
  return {
    specialist: args.specialist,
    task: args.task,
    projectId: args.projectId,
    environmentId: args.environmentId,
    requestedBy: args.requestedBy,
    ...(args.parentThreadId === undefined
      ? {}
      : { parentThreadId: args.parentThreadId }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.mode === undefined ? {} : { mode: args.mode }),
    ...(args.reasoningLevel === undefined
      ? {}
      : { override: { reasoningLevel: args.reasoningLevel } }),
  };
}

export interface TurnExecutionOverrides {
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  hostId?: string;
  environmentId?: string;
}

export interface ProjectDefaultsInfo {
  id: string;
  kind: "personal" | "standard";
  defaultExecutionOptions?: {
    providerId?: string;
    model?: string;
    reasoningLevel?: string;
    serviceTier?: string;
  } | null;
}

/**
 * Builds the turn request defaults for a sage when starting a turn without
 * prior UI-saved defaults (e.g. a brand-new sage messaged via CLI) or when
 * applying explicit CLI execution overrides.
 */
export function buildTurnDefaults(args: {
  existingDefaults: Record<string, unknown> | null;
  parentDefaults?: Record<string, unknown> | null;
  project: ProjectDefaultsInfo;
  overrides?: TurnExecutionOverrides;
}): Record<string, unknown> {
  const overrides = args.overrides ?? {};
  if (overrides.hostId !== undefined && overrides.environmentId !== undefined) {
    throw new Error("Cannot combine --machine and --environment.");
  }

  const next: Record<string, unknown> = {};
  if (args.existingDefaults !== null) {
    Object.assign(next, args.existingDefaults);
  } else {
    const parent = args.parentDefaults ?? null;
    if (parent !== null) {
      if (parent.projectId === args.project.id) {
        Object.assign(next, parent);
      } else {
        for (const key of [
          "providerId",
          "model",
          "reasoningLevel",
          "serviceTier",
        ] as const) {
          if (typeof parent[key] === "string" && parent[key] !== "") {
            next[key] = parent[key];
          }
        }
      }
    } else if (args.project.defaultExecutionOptions != null) {
      const exec = args.project.defaultExecutionOptions;
      if (exec.providerId) next.providerId = exec.providerId;
      if (exec.model) next.model = exec.model;
      if (exec.reasoningLevel) next.reasoningLevel = exec.reasoningLevel;
      if (exec.serviceTier) next.serviceTier = exec.serviceTier;
    }
    next.projectId = args.project.id;
  }

  if (typeof next.projectId !== "string" || !next.projectId) {
    next.projectId = args.project.id;
  }

  if (overrides.environmentId !== undefined) {
    next.environment = {
      type: "reuse",
      environmentId: overrides.environmentId,
    };
  } else if (overrides.hostId !== undefined) {
    next.environment =
      args.project.kind === "personal"
        ? {
            type: "host",
            hostId: overrides.hostId,
            workspace: { type: "personal" },
          }
        : {
            type: "host",
            hostId: overrides.hostId,
            workspace: { type: "unmanaged", path: null },
          };
  } else if (next.environment === undefined || next.environment === null) {
    next.environment =
      args.project.kind === "personal"
        ? { type: "host", workspace: { type: "personal" } }
        : { type: "project-default" };
  }

  const existingSources =
    next.executionInputSources &&
    typeof next.executionInputSources === "object" &&
    !Array.isArray(next.executionInputSources)
      ? { ...(next.executionInputSources as Record<string, string>) }
      : {};
  existingSources.permissionMode = "explicit";
  if (overrides.providerId !== undefined) {
    next.providerId = overrides.providerId;
    existingSources.providerId = "explicit";
  }
  if (overrides.model !== undefined) {
    next.model = overrides.model;
    existingSources.model = "explicit";
  }
  if (overrides.reasoningLevel !== undefined) {
    next.reasoningLevel = overrides.reasoningLevel;
    existingSources.reasoningLevel = "explicit";
  }

  next.permissionMode = "full";
  next.executionInputSources = existingSources;
  return next;
}
