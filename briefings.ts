import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  briefingDataSchema,
  type Briefing,
  type BriefingData,
  type BriefingMedia,
  type BriefingToolInput,
  type BriefingWithHistory,
  type TranscriptMessage,
} from "./briefing-contract.ts";

/** Append-only migrations for briefings, applied after optchat MIGRATIONS. */
export const BRIEFING_MIGRATIONS = [
  `CREATE TABLE briefings (
     sage TEXT NOT NULL,
     id TEXT NOT NULL,
     anchor_i INTEGER NOT NULL,
     updated_i INTEGER NOT NULL,
     update_count INTEGER NOT NULL,
     rolled_json TEXT NOT NULL,
     data_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (sage, id)
   ) WITHOUT ROWID`,
  `CREATE INDEX briefings_by_updated ON briefings (sage, updated_i)`,
];

const MAX_ROLLED_MESSAGES = 60;
const MAX_LISTED_BRIEFINGS = 100;
const CONTEXT_BRIEFINGS_LIMIT = 3;

interface BriefingRow {
  sage: string;
  id: string;
  anchor_i: number;
  updated_i: number;
  update_count: number;
  rolled_json: string;
  data_json: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertBriefingOptions {
  sageId: string;
  input: BriefingToolInput;
  /** Resolved stored media for this upsert, or undefined to preserve existing on update. */
  media?: readonly BriefingMedia[];
  /** The first message index of the turn calling sage_briefing, if known. */
  turnStart: number | null;
  /** Total messages currently logged in the chat (next message index). */
  messageCount: number;
  now?: string;
}

export interface UpsertBriefingResult {
  briefing: Briefing;
  created: boolean;
}

function parseRow(row: BriefingRow): Briefing {
  const rolledRaw: unknown = JSON.parse(row.rolled_json);
  const rolledMessageIds = Array.isArray(rolledRaw)
    ? rolledRaw.filter(
        (value): value is number =>
          typeof value === "number" && Number.isInteger(value) && value >= 0,
      )
    : [];
  const data = briefingDataSchema.parse(JSON.parse(row.data_json));
  return {
    id: row.id,
    sageId: row.sage,
    anchorI: row.anchor_i,
    updatedI: row.updated_i,
    updateCount: row.update_count,
    rolledMessageIds,
    data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readCount(row: unknown): number {
  if (
    typeof row === "object" &&
    row !== null &&
    "count" in row &&
    typeof row.count === "number"
  ) {
    return row.count;
  }
  return 0;
}

export class BriefingStore {
  private sql: {
    get: Database.Statement;
    list: Database.Statement;
    upsert: Database.Statement;
    bumpUpdatedI: Database.Statement;
    deleteForSage: Database.Statement;
    rollableMessages: Database.Statement;
    messagesInRange: Database.Statement;
    unreadCount: Database.Statement;
  };

  constructor(db: Database.Database) {
    const cols =
      "sage, id, anchor_i, updated_i, update_count, rolled_json, data_json, created_at, updated_at";
    const placeholders = "?, ?, ?, ?, ?, ?, ?, ?, ?";
    const upsertSql = [
      `INSERT INTO briefings (${cols}) VALUES (${placeholders})`,
      "ON CONFLICT (sage, id) DO UPDATE SET",
      "updated_i = excluded.updated_i, update_count = excluded.update_count,",
      "rolled_json = excluded.rolled_json, data_json = excluded.data_json,",
      "updated_at = excluded.updated_at",
    ].join(" ");
    const getSql = [
      `SELECT ${cols} FROM briefings`,
      "WHERE sage = ? AND id = ?",
    ].join(" ");
    const listSql = [
      `SELECT ${cols} FROM briefings`,
      "WHERE sage = ? ORDER BY updated_i ASC, created_at ASC LIMIT ?",
    ].join(" ");
    const rollableSql = [
      "SELECT i, kind FROM messages",
      "WHERE sage = ? AND i >= ? AND i <= ?",
      "AND kind IN ('work', 'sage') ORDER BY i ASC",
    ].join(" ");
    const rangeSql = [
      "SELECT i, kind, text, date FROM messages",
      "WHERE sage = ? AND i >= ? AND i <= ? ORDER BY i ASC",
    ].join(" ");
    const unreadSql = [
      "SELECT COUNT(*) AS count FROM messages",
      "WHERE sage = ? AND i > ? AND kind IN ('work', 'sage', 'acolyte')",
    ].join(" ");

    this.sql = {
      get: db.prepare(getSql),
      list: db.prepare(listSql),
      upsert: db.prepare(upsertSql),
      bumpUpdatedI: db.prepare(
        "UPDATE briefings SET updated_i = ? WHERE sage = ? AND id = ? AND updated_i < ?",
      ),
      deleteForSage: db.prepare("DELETE FROM briefings WHERE sage = ?"),
      rollableMessages: db.prepare(rollableSql),
      messagesInRange: db.prepare(rangeSql),
      unreadCount: db.prepare(unreadSql),
    };
  }

  get(sageId: string, id: string): Briefing | null {
    const row = this.sql.get.get(sageId, id) as BriefingRow | undefined;
    return row === undefined ? null : parseRow(row);
  }

  list(sageId: string, limit = MAX_LISTED_BRIEFINGS): Briefing[] {
    const rows = this.sql.list.all(sageId, limit) as BriefingRow[];
    return rows.map(parseRow);
  }

  listWithHistory(
    sageId: string,
    limit = MAX_LISTED_BRIEFINGS,
  ): BriefingWithHistory[] {
    const briefings = this.list(sageId, limit);
    return briefings.map((briefing) => ({
      ...briefing,
      rolledMessages: this.resolveMessages(sageId, briefing.rolledMessageIds),
    }));
  }

  /**
   * Creates a new briefing or updates an existing one in place, pulling its
   * render position (`updatedI`) forward and rolling prior work/sage turns in.
   */
  upsert(options: UpsertBriefingOptions): UpsertBriefingResult {
    const { sageId, input, media, turnStart, messageCount } = options;
    const now = options.now ?? new Date().toISOString();
    const { id: requestedId, media: _rawMedia, ...rawData } = input;
    const latestI = Math.max(0, messageCount - 1);
    const positionI = Math.max(turnStart ?? latestI, latestI);

    if (requestedId === undefined) {
      const data: BriefingData = briefingDataSchema.parse({
        ...rawData,
        media: media ?? [],
      });
      const id = `bf_${randomUUID().slice(0, 8)}`;
      const anchorI = turnStart ?? latestI;
      this.sql.upsert.run(
        sageId,
        id,
        anchorI,
        positionI,
        1,
        JSON.stringify([]),
        JSON.stringify(data),
        now,
        now,
      );
      return {
        briefing: {
          id,
          sageId,
          anchorI,
          updatedI: positionI,
          updateCount: 1,
          rolledMessageIds: [],
          data,
          createdAt: now,
          updatedAt: now,
        },
        created: true,
      };
    }

    const existing = this.get(sageId, requestedId);
    if (existing === null) {
      const available = this.list(sageId)
        .slice(-CONTEXT_BRIEFINGS_LIMIT)
        .map((each) => `${each.id} ("${each.data.title}")`)
        .join(", ");
      const hint =
        available === ""
          ? "No briefings exist yet; omit id to create one."
          : `Available: ${available}`;
      throw new Error(`No briefing "${requestedId}" in this chat. ${hint}`);
    }

    const data: BriefingData = briefingDataSchema.parse({
      ...rawData,
      media: media ?? existing.data.media,
    });

    const rolled = this.collectRolledIds(
      sageId,
      existing,
      turnStart,
      positionI,
    );
    const updateCount = existing.updateCount + 1;
    const updatedI = Math.max(existing.updatedI, positionI);

    this.sql.upsert.run(
      sageId,
      existing.id,
      existing.anchorI,
      updatedI,
      updateCount,
      JSON.stringify(rolled),
      JSON.stringify(data),
      existing.createdAt,
      now,
    );

    return {
      briefing: {
        ...existing,
        updatedI,
        updateCount,
        rolledMessageIds: rolled,
        data,
        updatedAt: now,
      },
      created: false,
    };
  }

  /**
   * Advances `updatedI` once the turn that emitted/updated a briefing finishes
   * logging its messages, so the card sits cleanly at the end of that turn.
   */
  advanceTo(sageId: string, briefingId: string, messageI: number): void {
    if (messageI < 0) return;
    this.sql.bumpUpdatedI.run(messageI, sageId, briefingId, messageI);
  }

  deleteForSage(sageId: string): void {
    this.sql.deleteForSage.run(sageId);
  }

  /**
   * Concise read-watermark and active-briefing summary for a turn's context,
   * so the agent knows whether an unread briefing should be updated in place.
   */
  turnContext(
    sageId: string,
    lastSeenI: number | null,
    totalMessages: number,
  ): string | null {
    const recent = this.list(sageId).slice(-CONTEXT_BRIEFINGS_LIMIT);
    const unreadSince =
      lastSeenI === null
        ? totalMessages
        : readCount(this.sql.unreadCount.get(sageId, lastSeenI));

    if (recent.length === 0 && unreadSince === 0) return null;

    const lines: string[] = [];
    if (lastSeenI === null) {
      if (totalMessages > 0) {
        lines.push(
          `Read state: user has not opened chat since tracking began (${totalMessages} logged).`,
        );
      }
    } else if (unreadSince > 0) {
      const unit = unreadSince === 1 ? "update" : "updates";
      lines.push(
        `Read state: user last read through message ${lastSeenI} (${unreadSince} unread ${unit} since).`,
      );
    } else {
      lines.push(`Read state: user has read up to message ${lastSeenI}.`);
    }

    if (recent.length > 0) {
      lines.push(
        "Recent briefings (pass id to sage_briefing to update in place and pull to latest):",
      );
      for (const briefing of recent.reverse()) {
        const isUnread = lastSeenI === null || briefing.updatedI > lastSeenI;
        const tag = isUnread
          ? "UNREAD — prefer updating this id if this turn continues the same workstream"
          : "read";
        const meta = `status: ${briefing.data.status}, updates: ${briefing.updateCount}`;
        lines.push(`- ${briefing.id} ("${briefing.data.title}", ${meta}, ${tag})`);
      }
    }

    return lines.join("\n");
  }

  private collectRolledIds(
    sageId: string,
    existing: Briefing,
    turnStart: number | null,
    positionI: number,
  ): number[] {
    const merged = new Set<number>(existing.rolledMessageIds);
    const candidates = this.sql.rollableMessages.all(
      sageId,
      existing.anchorI,
      positionI,
    ) as { i: number; kind: string }[];

    const currentTurnBoundary = turnStart ?? positionI + 1;
    for (const candidate of candidates) {
      // Keep the current turn's own sage reply visible; roll prior sage replies
      // and all work reports from anchorI through this update.
      if (candidate.kind === "sage" && candidate.i >= currentTurnBoundary) {
        continue;
      }
      merged.add(candidate.i);
    }

    const sorted = [...merged].sort((left, right) => left - right);
    if (sorted.length <= MAX_ROLLED_MESSAGES) return sorted;
    return sorted.slice(sorted.length - MAX_ROLLED_MESSAGES);
  }

  private resolveMessages(
    sageId: string,
    ids: readonly number[],
  ): TranscriptMessage[] {
    if (ids.length === 0) return [];
    const wanted = new Set(ids);
    const minI = Math.min(...ids);
    const maxI = Math.max(...ids);
    const rows = this.sql.messagesInRange.all(
      sageId,
      minI,
      maxI,
    ) as TranscriptMessage[];
    return rows.filter((row) => wanted.has(row.i));
  }
}
