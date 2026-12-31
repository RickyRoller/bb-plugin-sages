import { z } from "zod";

export const briefingStatusSchema = z.enum([
  "working",
  "needs_input",
  "ready",
  "blocked",
]);
export type BriefingStatus = z.infer<typeof briefingStatusSchema>;

export const briefingItemStatusSchema = z.enum([
  "pending",
  "working",
  "done",
  "blocked",
  "failed",
]);
export type BriefingItemStatus = z.infer<typeof briefingItemStatusSchema>;

export const briefingCheckStatusSchema = z.enum([
  "pass",
  "fail",
  "skipped",
  "running",
]);
export type BriefingCheckStatus = z.infer<typeof briefingCheckStatusSchema>;

export const briefingLinkSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    threadId: z.string().trim().min(1).max(80).optional(),
    url: z.string().trim().min(1).max(2000).optional(),
    path: z.string().trim().min(1).max(400).optional(),
  })
  .refine(
    (link) =>
      link.threadId !== undefined ||
      link.url !== undefined ||
      link.path !== undefined,
    { message: "Link must provide threadId, url, or path" },
  );
export type BriefingLink = z.infer<typeof briefingLinkSchema>;

export const briefingItemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  status: briefingItemStatusSchema,
  summary: z
    .string()
    .trim()
    .max(400)
    .default("")
    .describe("Brief, high-level summary of what happened or where this workstream stands"),
  threadId: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().min(1).max(2000).optional(),
  links: z.array(briefingLinkSchema).max(6).default([]),
});
export type BriefingItem = z.infer<typeof briefingItemSchema>;

export const briefingCheckSchema = z.object({
  name: z.string().trim().min(1).max(80),
  status: briefingCheckStatusSchema,
  detail: z.string().trim().max(400).optional(),
});
export type BriefingCheck = z.infer<typeof briefingCheckSchema>;

export const briefingMediaKindSchema = z.enum(["image", "video"]);
export type BriefingMediaKind = z.infer<typeof briefingMediaKindSchema>;

export const BRIEFING_MEDIA_ROUTE = "/briefing-media";

export function briefingMediaUrl(
  pluginId: string,
  sageId: string,
  mediaId: string,
): string {
  const encodedPlugin = encodeURIComponent(pluginId);
  const params = new URLSearchParams({ sageId, id: mediaId });
  return `/api/v1/plugins/${encodedPlugin}/http${BRIEFING_MEDIA_ROUTE}?${params}`;
}

export const briefingMediaInputSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      "Absolute local path to a screenshot or screen recording (png, jpg, webp, gif, mp4, mov, webm)",
    ),
  caption: z.string().trim().max(240).optional(),
  kind: briefingMediaKindSchema
    .optional()
    .describe("Optional; inferred from file extension when omitted"),
});
export type BriefingMediaInput = z.infer<typeof briefingMediaInputSchema>;

export const briefingMediaSchema = z.object({
  id: z.string().trim().min(1).max(64),
  kind: briefingMediaKindSchema,
  mimeType: z.string().trim().min(1).max(120),
  filename: z.string().trim().min(1).max(255),
  caption: z.string().trim().max(240).optional(),
  sourcePath: z.string().trim().min(1).max(1000).optional(),
});
export type BriefingMedia = z.infer<typeof briefingMediaSchema>;

export const briefingProgressSchema = z
  .object({
    done: z.number().int().min(0),
    total: z.number().int().min(1),
    label: z.string().trim().max(80).optional(),
  })
  .refine((progress) => progress.done <= progress.total, {
    message: "progress.done cannot exceed progress.total",
  });
export type BriefingProgress = z.infer<typeof briefingProgressSchema>;

export const briefingDataSchema = z.object({
  title: z.string().trim().min(1).max(140),
  status: briefingStatusSchema,
  summary: z.string().trim().max(500).optional(),
  progress: briefingProgressSchema.optional(),
  needsYou: z.array(z.string().trim().min(1).max(400)).max(12).default([]),
  items: z
    .array(briefingItemSchema)
    .max(30)
    .default([])
    .describe("Workstreams, each with a brief summary of what happened"),
  checks: z.array(briefingCheckSchema).max(20).default([]),
  media: z.array(briefingMediaSchema).max(24).default([]),
});
export type BriefingData = z.infer<typeof briefingDataSchema>;

export const briefingToolInputSchema = briefingDataSchema
  .omit({ media: true })
  .extend({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Existing briefing id to update and pull to latest; omit for a new one",
      ),
    media: z
      .array(briefingMediaInputSchema)
      .max(24)
      .optional()
      .describe(
        "Screenshots or recordings (absolute local paths) for thumbnails and lightbox. Omit on update to keep existing.",
      ),
  });
export type BriefingToolInput = z.infer<typeof briefingToolInputSchema>;

export const briefingSchema = z.object({
  id: z.string(),
  sageId: z.string(),
  anchorI: z.number().int().min(0),
  updatedI: z.number().int().min(0),
  updateCount: z.number().int().min(1),
  rolledMessageIds: z.array(z.number().int().min(0)),
  data: briefingDataSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Briefing = z.infer<typeof briefingSchema>;

export const transcriptMessageSchema = z.object({
  i: z.number().int().min(0),
  kind: z.string(),
  text: z.string(),
  date: z.string(),
});
export type TranscriptMessage = z.infer<typeof transcriptMessageSchema>;

export const briefingWithHistorySchema = briefingSchema.extend({
  rolledMessages: z.array(transcriptMessageSchema).default([]),
});
export type BriefingWithHistory = z.infer<typeof briefingWithHistorySchema>;

export type TranscriptEntry<M extends TranscriptMessage = TranscriptMessage> =
  | { kind: "message"; message: M }
  | { kind: "briefing"; briefing: Briefing; rolledMessages: M[] };

export interface ResolvedProgress {
  done: number;
  total: number;
  percent: number;
  label: string | null;
}

/** Resolves explicit progress or derives it from workstream items. */
export function resolveProgress(data: BriefingData): ResolvedProgress | null {
  if (data.progress !== undefined) {
    const { done, total, label } = data.progress;
    return {
      done,
      total,
      percent: Math.round((done / total) * 100),
      label: label ?? null,
    };
  }
  if (data.items.length === 0) return null;
  const done = data.items.filter((item) => item.status === "done").length;
  const total = data.items.length;
  return {
    done,
    total,
    percent: Math.round((done / total) * 100),
    label: null,
  };
}

/**
 * Identifies `sage` messages that directly reply to a `user` message.
 * Those replies belong to the user's conversation and must never be hidden
 * or rolled into a briefing card's collapsed history.
 */
export function protectedUserReplyIds(
  messages: readonly Pick<TranscriptMessage, "i" | "kind">[],
): Set<number> {
  const protectedIds = new Set<number>();
  let inUserTurn = false;
  for (const message of messages) {
    if (message.kind === "user") {
      inUserTurn = true;
    } else if (message.kind === "work" || message.kind === "acolyte") {
      inUserTurn = false;
    } else if (message.kind === "sage") {
      if (inUserTurn) protectedIds.add(message.i);
      inUserTurn = false;
    }
  }
  return protectedIds;
}

/**
 * Computes which message IDs should be rolled into an updated briefing card.
 * Keeps prior rolled IDs (minus any direct user replies), rolls only
 * unattended background `work`/`sage` messages after the latest `user`
 * message, and never rolls direct replies to user messages or the current
 * turn's own `sage` reply.
 */
export function selectRolledMessageIds(options: {
  existingRolled: readonly number[];
  messages: readonly Pick<TranscriptMessage, "i" | "kind">[];
  currentTurnBoundary: number;
  maxRolled: number;
}): number[] {
  const { existingRolled, messages, currentTurnBoundary, maxRolled } = options;
  const userReplyIds = protectedUserReplyIds(messages);

  let lastUserI = -1;
  for (const message of messages) {
    if (message.kind === "user" && message.i > lastUserI) {
      lastUserI = message.i;
    }
  }

  const merged = new Set<number>();
  for (const id of existingRolled) {
    if (!userReplyIds.has(id)) merged.add(id);
  }

  for (const message of messages) {
    if (message.kind !== "work" && message.kind !== "sage") continue;
    if (message.i <= lastUserI) continue;
    if (message.kind === "sage") {
      if (userReplyIds.has(message.i)) continue;
      if (message.i >= currentTurnBoundary) continue;
    }
    merged.add(message.i);
  }

  const sorted = [...merged].sort((left, right) => left - right);
  if (sorted.length <= maxRolled) return sorted;
  return sorted.slice(sorted.length - maxRolled);
}

/**
 * Interleaves briefings into the message list at each briefing's `updatedI`
 * and hides non-user messages that were rolled into a visible briefing.
 */
export function foldTranscript<M extends TranscriptMessage>(
  messages: readonly M[],
  briefings: readonly (Briefing & { rolledMessages?: readonly M[] })[],
): TranscriptEntry<M>[] {
  if (briefings.length === 0) {
    return messages.map((message) => ({ kind: "message", message }));
  }

  const ordered = [...briefings].sort(
    (left, right) =>
      left.updatedI - right.updatedI || left.id.localeCompare(right.id),
  );
  const byMessageId = new Map<number, M>(
    messages.map((message) => [message.i, message]),
  );
  const userReplyIds = protectedUserReplyIds(messages);

  // Latest briefing claiming a rolled message owns it; user messages and
  // direct sage replies to user messages stay inline.
  const hiddenIds = new Set<number>();
  const ownerByMessage = new Map<number, string>();
  for (const briefing of ordered) {
    for (const id of briefing.rolledMessageIds) {
      if (userReplyIds.has(id)) continue;
      const msg = byMessageId.get(id);
      if (msg !== undefined && msg.kind === "user") continue;
      hiddenIds.add(id);
      ownerByMessage.set(id, briefing.id);
    }
  }

  const rolledByBriefing = new Map<string, M[]>();
  for (const briefing of ordered) {
    const byId = new Map<number, M>();
    for (const msg of briefing.rolledMessages ?? []) {
      if (msg.kind !== "user" && !userReplyIds.has(msg.i)) {
        byId.set(msg.i, msg);
      }
    }
    for (const id of briefing.rolledMessageIds) {
      if (ownerByMessage.get(id) !== briefing.id) continue;
      const msg = byMessageId.get(id);
      if (msg !== undefined) byId.set(msg.i, msg);
    }
    const rolled = [...byId.values()].sort((left, right) => left.i - right.i);
    rolledByBriefing.set(briefing.id, rolled);
  }

  const entries: TranscriptEntry<M>[] = [];
  let cursor = 0;
  const emitThrough = (maxI: number) => {
    while (cursor < ordered.length && ordered[cursor]!.updatedI <= maxI) {
      const briefing = ordered[cursor]!;
      entries.push({
        kind: "briefing",
        briefing,
        rolledMessages: rolledByBriefing.get(briefing.id) ?? [],
      });
      cursor += 1;
    }
  };

  for (const message of messages) {
    emitThrough(message.i - 1);
    if (!hiddenIds.has(message.i)) {
      entries.push({ kind: "message", message });
    }
    emitThrough(message.i);
  }

  while (cursor < ordered.length) {
    const briefing = ordered[cursor]!;
    entries.push({
      kind: "briefing",
      briefing,
      rolledMessages: rolledByBriefing.get(briefing.id) ?? [],
    });
    cursor += 1;
  }

  return entries;
}

/**
 * The briefings that belong to the loaded page of history. While earlier
 * messages are still unloaded (`more`), briefings last updated before the
 * first loaded message wait for that page, rather than piling up above it.
 * With no messages loaded (history not in yet) none show, so briefings that
 * resolve first do not flash in and vanish once the page arrives.
 */
export function briefingsInWindow<B extends Pick<Briefing, "updatedI">>(
  briefings: readonly B[],
  messages: readonly Pick<TranscriptMessage, "i">[],
  more: boolean,
): readonly B[] {
  const first = messages[0];
  if (first === undefined) return [];
  if (!more) return briefings;
  return briefings.filter((briefing) => briefing.updatedI >= first.i);
}
