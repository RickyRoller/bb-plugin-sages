// The memory engine behind a sage's chat: one chat that never ends.
//
// Every message is logged word for word. In the background a cheap model
// compresses the log into a binary tree of lines of at most 512 bytes, and
// each turn sees the "view": lines covering the whole chat, fine for recent
// messages and coarse for old ones, 64-128 KB in all. The design is
// UniiChat's (see README.md); sizes are UTF-8 bytes, never tokens.
//
// This file knows nothing about bb. It needs a SQLite handle and a function
// that calls a model.
import type Database from "better-sqlite3";

export const LINE_BYTES = 512;
const VIEW_MAX = 128_000;
const VIEW_MIN = 64_000;
const COMPACTION_VIEW_MAX = 32_000;
const COMPACTION_VIEW_MIN = 16_000;
/** A message never holds more characters than this; longer text is split. */
const MESSAGE_CHARS = 30_000;
const PARALLEL = 8;
/** A message's node waits until fewer than this many before it are unbuilt. */
const WINDOW = 8;
const TRIES = 5;
/** How long a failed call waits before it is tried again; doubles per failure in a row. */
const RETRY_MS = 30_000;
/** The longest wait between tries while calls keep failing. */
const RETRY_MAX_MS = 30 * 60_000;
const UNBUILT = "(not summarized yet: zoom it)";

export type Kind = "user" | "sage" | "tool" | "echo" | "work" | "acolyte";
/** Tree node (l, i): the 2^l messages from i·2^l on. */
export type Ref = [l: number, i: number];
export interface Message {
  i: number;
  kind: Kind;
  text: string;
  date: string;
}
/**
 * Calls the compaction model with one conversation: user and assistant
 * messages alternating, starting and ending with the user.
 */
export type Summarize = (
  conversation: string[],
  signal: AbortSignal,
) => Promise<string>;

/** Statements for bb.storage.migrate: append-only, never edit one. */
export const MIGRATIONS = [
  `CREATE TABLE messages (
     sage TEXT NOT NULL, i INTEGER NOT NULL, kind TEXT NOT NULL,
     text TEXT NOT NULL, date TEXT NOT NULL, PRIMARY KEY (sage, i)
   ) WITHOUT ROWID`,
  `CREATE TABLE nodes (
     sage TEXT NOT NULL, l INTEGER NOT NULL, i INTEGER NOT NULL,
     text TEXT NOT NULL, PRIMARY KEY (sage, l, i)
   ) WITHOUT ROWID`,
  `CREATE TABLE views (sage TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID`,
];

const bytes = (text: string) => Buffer.byteLength(text);

/**
 * Shrinks a view by merging its most due sibling pairs, each into its built
 * parent, until it fits `target` or nothing more can merge. A pair's due is
 * how long ago it ended, measured in its own line size; equal pairs merge
 * oldest first. This is the order of Taelin's rollback push at any budget.
 * Returns whether anything merged.
 */
export function shrink(
  view: Ref[],
  total: number,
  target: number,
  size: (ref: Ref) => number,
  built: (ref: Ref) => boolean,
): boolean {
  let current = view.reduce((sum, ref) => sum + size(ref), 0);
  let merged = false;
  while (current > target) {
    let best = -1;
    let bestDue = -Infinity;
    for (let k = 0; k + 1 < view.length; k += 1) {
      const [l, i] = view[k]!;
      const [nextL, nextI] = view[k + 1]!;
      if (l !== nextL || i % 2 !== 0 || nextI !== i + 1) continue;
      const due = (total + 1) / 2 ** l - i;
      if (due > bestDue && built([l + 1, i / 2])) {
        best = k;
        bestDue = due;
      }
    }
    if (best < 0) break;
    const [l, i] = view[best]!;
    const parent: Ref = [l + 1, i / 2];
    current += size(parent) - size(view[best]!) - size(view[best + 1]!);
    view.splice(best, 2, parent);
    merged = true;
  }
  return merged;
}

function split(kind: Kind, text: string): string[] {
  if (text.length <= MESSAGE_CHARS) return text === "" ? [] : [text];
  if (kind === "echo") {
    // Tool output is clipped to its head and tail.
    const half = MESSAGE_CHARS / 2;
    const cut = text.length - MESSAGE_CHARS;
    return [
      `${text.slice(0, half)}\n[... ${cut} characters clipped ...]\n${text.slice(-half)}`,
    ];
  }
  // Any other long text is never cut: it becomes several messages in a row.
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += MESSAGE_CHARS) {
    parts.push(text.slice(at, at + MESSAGE_CHARS));
  }
  return parts;
}

const RULER = "-".repeat(LINE_BYTES);

function tooLong(line: string): string {
  const head = Buffer.from(line).subarray(0, LINE_BYTES).toString();
  return [
    `Too long: your line is ${bytes(line)} bytes, over the ${LINE_BYTES}-byte limit. Write`,
    "the whole line again for the same <input>, cutting just enough of the",
    "least valuable items to fit before this cut:",
    `${head}| ← LIMIT`,
  ].join("\n");
}

interface ViewState {
  view: Ref[];
  /** A batch that could not reach VIEW_MIN yet and continues at each message. */
  shrinking: boolean;
  compactionView: Ref[];
  compactionShrinking: boolean;
}

export interface ChatStats {
  messages: number;
  viewBytes: number;
  /** Nodes whose inputs exist but which are not built yet. */
  pending: number;
  /** Set while compaction calls keep failing: the last error and the next try. */
  failing: { error: string; failures: number; retryAt: string } | null;
}

export class Chat {
  private count = 0;
  private state: ViewState = {
    view: [],
    shrinking: false,
    compactionView: [],
    compactionShrinking: false,
  };
  /** Messages without a node yet, ascending. */
  private unbuilt: number[] = [];
  /** Merges whose two halves are built, waiting for a call. */
  private merges: Ref[] = [];
  private failedMessages = new Set<number>();
  private failedMerges: Ref[] = [];
  /** Tries failed calls again after a pause, so a quiet chat still heals. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the paused calls are tried again, while backing off. */
  private retryAt: number | null = null;
  /** Calls failed in a row; a success resets it. */
  private failures = 0;
  /** Pauses in a row; each one is twice as long as the last. */
  private pauses = 0;
  private lastError = "";
  private inflight = new Set<number>();
  private running = 0;
  private sizes = new Map<number, number>();
  private waiters: (() => void)[] = [];
  private abort = new AbortController();
  private sql: Record<
    | "message"
    | "addMessage"
    | "countMessages"
    | "node"
    | "addNode"
    | "loadView"
    | "saveView"
    | "unbuiltMessages"
    | "pendingMerges"
    | "history",
    Database.Statement
  >;

  private db: Database.Database;
  private sage: string;
  private summarize: Summarize;
  private onChange: (error?: unknown) => void;

  constructor(
    db: Database.Database,
    sage: string,
    summarize: Summarize,
    /** Called after the tree changes, and with the error of a failed call. */
    onChange: (error?: unknown) => void = () => {},
  ) {
    this.db = db;
    this.sage = sage;
    this.summarize = summarize;
    this.onChange = onChange;
    this.sql = {
      message: db.prepare(
        "SELECT i, kind, text, date FROM messages WHERE sage = ? AND i = ?",
      ),
      addMessage: db.prepare(
        "INSERT INTO messages (sage, i, kind, text, date) VALUES (?, ?, ?, ?, ?)",
      ),
      countMessages: db.prepare(
        "SELECT COALESCE(MAX(i) + 1, 0) AS count FROM messages WHERE sage = ?",
      ),
      node: db.prepare(
        "SELECT text FROM nodes WHERE sage = ? AND l = ? AND i = ?",
      ),
      addNode: db.prepare(
        "INSERT INTO nodes (sage, l, i, text) VALUES (?, ?, ?, ?) ON CONFLICT (sage, l, i) DO NOTHING",
      ),
      loadView: db.prepare("SELECT state FROM views WHERE sage = ?"),
      saveView: db.prepare(
        "INSERT INTO views (sage, state) VALUES (?, ?) ON CONFLICT (sage) DO UPDATE SET state = excluded.state",
      ),
      unbuiltMessages: db.prepare(
        "SELECT i FROM messages m WHERE sage = ? AND NOT EXISTS (SELECT 1 FROM nodes WHERE sage = m.sage AND l = 0 AND i = m.i) ORDER BY i",
      ),
      pendingMerges: db.prepare(
        `SELECT a.l + 1 AS l, a.i / 2 AS i FROM nodes a
         JOIN nodes b ON b.sage = a.sage AND b.l = a.l AND b.i = a.i + 1
         WHERE a.sage = ? AND a.i % 2 = 0 AND NOT EXISTS
           (SELECT 1 FROM nodes WHERE sage = a.sage AND l = a.l + 1 AND i = a.i / 2)
         ORDER BY a.l, a.i`,
      ),
      history: db.prepare(
        "SELECT i, kind, text, date FROM messages WHERE sage = ? AND kind IN ('user', 'sage', 'work', 'acolyte') AND i < ? ORDER BY i DESC LIMIT ?",
      ),
    };
    this.loadFromDb();
    this.pump();
  }

  private dbMessageCount(): number {
    const { count } = this.sql.countMessages.get(this.sage) as {
      count: number;
    };
    return count;
  }

  private loadFromDb(): void {
    this.count = this.dbMessageCount();
    // The view is loaded, never rebuilt from the log: a rebuilt view differs
    // from the live one and every cached prefix of it dies.
    const saved = this.sql.loadView.get(this.sage) as
      | { state: string }
      | undefined;
    this.state =
      saved === undefined
        ? {
            view: [],
            shrinking: false,
            compactionView: [],
            compactionShrinking: false,
          }
        : (JSON.parse(saved.state) as ViewState);
    // Scan for work at load or after resyncing with external writes.
    this.unbuilt = (
      this.sql.unbuiltMessages.all(this.sage) as { i: number }[]
    ).map((row) => row.i);
    this.merges = (
      this.sql.pendingMerges.all(this.sage) as { l: number; i: number }[]
    ).map((row): Ref => [row.l, row.i]);
  }

  /** Logs one message, split in several when long. Returns their ids. */
  append(kind: Kind, text: string, date = new Date().toISOString()): number[] {
    const parts = split(kind, text);
    if (parts.length === 0) return [];
    const ids: number[] = [];
    try {
      const tx = this.db.transaction(() => {
        if (this.dbMessageCount() !== this.count) this.loadFromDb();
        for (const part of parts) {
          const i = this.count;
          this.sql.addMessage.run(this.sage, i, kind, part, date);
          this.count += 1;
          ids.push(i);
          this.unbuilt.push(i);
          this.state.view.push([0, i]);
          this.state.compactionView.push([0, i]);
          // A message that fits is its own node, word for word, with no call.
          const line = `${kind}: ${part}`;
          if (bytes(line) <= LINE_BYTES) this.built([0, i], line);
          this.fit();
        }
        this.sql.saveView.run(this.sage, JSON.stringify(this.state));
      });
      if (typeof tx.immediate === "function") tx.immediate();
      else tx();
    } catch (error) {
      try {
        this.loadFromDb();
      } catch {
        // Preserve the original write error if resync also fails.
      }
      throw error;
    }
    if (ids.length > 0) {
      // A failed call is tried again at the next message, unless calls keep
      // failing: then only the backoff timer tries again.
      if (this.retryAt === null) this.retryFailed();
      this.onChange();
    }
    return ids;
  }

  /** Queues the failed calls again. */
  private retryFailed(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryAt = null;
    this.failedMessages.clear();
    this.merges.push(...this.failedMerges.splice(0));
    this.pump();
  }

  /** The view every turn starts from. Render it before logging the turn's message. */
  render(): string {
    return this.renderLines(this.state.view);
  }

  /** The smaller 16–32 KB view, used for an acolyte's <main> so two views fit provider input caps. */
  renderCompact(): string {
    return this.renderLines(this.state.compactionView);
  }

  /** Resolves once every logged message is summarized or its call failed. */
  settled(): Promise<void> {
    if (this.isSettled()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Opens line id+n into the two lines under it; n = 1 gives the message whole. */
  zoom(id: number, n: number): string {
    const l = Math.log2(n);
    if (!Number.isInteger(l) || l < 0 || !Number.isInteger(id) || id < 0) {
      throw new Error("n must be a power of 2 and id a message id");
    }
    if (id % n !== 0) throw new Error(`id must be a multiple of n (${n})`);
    if (id >= this.count) {
      throw new Error(`No message ${id}: the chat has ${this.count} messages`);
    }
    if (n === 1) {
      const message = this.message(id);
      return `${message.kind}: ${message.text}`;
    }
    const i = id / n;
    return [2 * i, 2 * i + 1]
      .filter((child) => child * (n / 2) < this.count)
      .map((child) => this.line([l - 1, child]))
      .join("\n");
  }

  date(id: number): string {
    return this.message(id).date;
  }

  /** The user's, the sage's and the specialists' messages before `before`, oldest first. */
  history(before: number | null, limit: number): Message[] {
    const rows = this.sql.history.all(
      this.sage,
      before ?? this.count,
      limit,
    ) as Message[];
    return rows.reverse();
  }

  stats(): ChatStats {
    return {
      messages: this.count,
      viewBytes: this.size(this.state.view),
      pending:
        this.unbuilt.length + this.merges.length + this.failedMerges.length,
      failing:
        this.failures === 0
          ? null
          : {
              error: this.lastError,
              failures: this.failures,
              retryAt: new Date(this.retryAt ?? Date.now()).toISOString(),
            },
    };
  }

  /** Stops background calls. The chat must not be used afterwards. */
  dispose(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.abort.abort();
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  /** Deletes the chat for good. */
  destroy(): void {
    this.dispose();
    this.db.transaction(() => {
      for (const table of ["messages", "nodes", "views"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE sage = ?`).run(this.sage);
      }
    })();
  }

  private message(i: number): Message {
    const message = this.sql.message.get(this.sage, i) as Message | undefined;
    if (message === undefined) throw new Error(`No message ${i}`);
    return message;
  }

  private node([l, i]: Ref): string | null {
    const row = this.sql.node.get(this.sage, l, i) as
      { text: string } | undefined;
    return row?.text ?? null;
  }

  private line(ref: Ref): string {
    const [l, i] = ref;
    const text = this.node(ref) ?? UNBUILT;
    return `${i * 2 ** l}+${2 ** l}|${text.replace(/\s*\n\s*/g, " ")}`;
  }

  private renderLines(view: Ref[]): string {
    return ["<chat>", ...view.map((ref) => this.line(ref)), "</chat>"].join(
      "\n",
    );
  }

  /** A line's bytes in a view. A built line never changes, so its size is kept. */
  private lineSize(ref: Ref): number {
    const key = ref[0] * 2 ** 40 + ref[1];
    let size = this.sizes.get(key);
    if (size === undefined) {
      size = bytes(this.line(ref)) + 1;
      if (this.node(ref) !== null) this.sizes.set(key, size);
    }
    return size;
  }

  private size(view: Ref[]): number {
    return view.reduce((sum, ref) => sum + this.lineSize(ref), 0);
  }

  /** The sawtooth: each view grows a line per message, then merges in one batch. */
  private fit(): void {
    const { state } = this;
    const lineSize = (ref: Ref) => this.lineSize(ref);
    const isBuilt = (ref: Ref) => this.node(ref) !== null;
    let merged = false;
    if (state.shrinking || this.size(state.view) > VIEW_MAX) {
      merged = shrink(state.view, this.count, VIEW_MIN, lineSize, isBuilt);
      state.shrinking = this.size(state.view) > VIEW_MIN;
    }
    if (
      merged ||
      state.compactionShrinking ||
      this.size(state.compactionView) > COMPACTION_VIEW_MAX
    ) {
      shrink(
        state.compactionView,
        this.count,
        COMPACTION_VIEW_MIN,
        lineSize,
        isBuilt,
      );
      state.compactionShrinking =
        this.size(state.compactionView) > COMPACTION_VIEW_MIN;
    }
  }

  /** Records a built node and queues the merge it completes, if any. */
  private built(ref: Ref, text: string): void {
    const [l, i] = ref;
    this.sql.addNode.run(this.sage, l, i, text);
    if (l === 0) {
      const at = this.unbuilt.indexOf(i);
      if (at >= 0) this.unbuilt.splice(at, 1);
    }
    const sibling = this.node([l, i ^ 1]);
    if (sibling === null) return;
    const parent: Ref = [l + 1, Math.floor(i / 2)];
    if (this.node(parent) !== null) return;
    // Two short lines are joined by a newline, with no call.
    const joined = i % 2 === 0 ? `${text}\n${sibling}` : `${sibling}\n${text}`;
    if (bytes(joined) <= LINE_BYTES) this.built(parent, joined);
    else if (!this.merges.some(([ml, mi]) => ml === parent[0] && mi === parent[1])) {
      this.merges.push(parent);
    }
  }

  private isSettled(): boolean {
    return (
      this.abort.signal.aborted ||
      // A failing compactor holds no message up.
      this.failures > 0 ||
      this.unbuilt.every((i) => this.failedMessages.has(i))
    );
  }

  private pump(): void {
    // While calls fail, one at a time probes the model, and none during a pause.
    const limit = this.failures > 0 ? 1 : PARALLEL;
    while (
      this.running < limit &&
      this.retryAt === null &&
      !this.abort.signal.aborted
    ) {
      const message = this.unbuilt
        .slice(0, WINDOW)
        .find((i) => !this.inflight.has(i) && !this.failedMessages.has(i));
      const ref: Ref | undefined =
        message === undefined ? this.merges.shift() : [0, message];
      if (ref === undefined) break;
      this.running += 1;
      if (ref[0] === 0) this.inflight.add(ref[1]);
      this.compact(ref)
        .then(
          (text) => {
            if (this.abort.signal.aborted) return;
            this.inflight.delete(ref[1]);
            this.failures = 0;
            this.pauses = 0;
            this.db.transaction(() => this.built(ref, text))();
            this.onChange();
          },
          (error: unknown) => {
            if (this.abort.signal.aborted) return;
            if (ref[0] === 0) {
              this.inflight.delete(ref[1]);
              this.failedMessages.add(ref[1]);
            } else this.failedMerges.push(ref);
            this.failures += 1;
            this.lastError = error instanceof Error ? error.message : String(error);
            if (this.retryTimer === null) {
              const wait = Math.min(
                RETRY_MS * 2 ** Math.min(this.pauses, 20),
                RETRY_MAX_MS,
              );
              this.pauses += 1;
              this.retryAt = Date.now() + wait;
              this.retryTimer = setTimeout(() => {
                this.retryTimer = null;
                this.retryFailed();
              }, wait);
            }
            this.onChange(error);
          },
        )
        .finally(() => {
          this.running -= 1;
          this.pump();
          if (this.isSettled()) {
            this.waiters.splice(0).forEach((resolve) => resolve());
          }
        });
    }
  }

  /** One compaction: builds a node's line with the model. */
  private async compact(ref: Ref): Promise<string> {
    const [l, i] = ref;
    const first = i * 2 ** l;
    const end = first + 2 ** l;
    // The view ends at the node and stops at the first unbuilt line, so no
    // call ever sees a placeholder or half a message.
    const context: Ref[] = [];
    for (const line of this.state.compactionView) {
      const lineEnd = (line[1] + 1) * 2 ** line[0];
      if (lineEnd > (l === 0 ? first : end) || this.node(line) === null) break;
      context.push(line);
    }
    let task: string;
    if (l === 0) {
      const message = this.message(i);
      task = [
        `Compaction: compress message ${i} into one line of at most ${LINE_BYTES} bytes`,
        "(about 70 words), the length of this ruler:",
        RULER,
        "<input>",
        `${message.kind}: ${message.text}`,
        "</input>",
      ].join("\n");
    } else {
      const a: Ref = [l - 1, 2 * i];
      const b: Ref = [l - 1, 2 * i + 1];
      const name = (half: Ref) => this.line(half).split("|", 1)[0];
      task = [
        `Compaction: merge lines ${name(a)} and ${name(b)}, adjacent, into one line of at most`,
        `${LINE_BYTES} bytes (about 70 words), the length of this ruler:`,
        RULER,
        `<chat> may hold their messages, ${first} to ${end - 1}, in more detail: take details`,
        "of them from there too.",
        "<input>",
        this.line(a),
        this.line(b),
        "</input>",
      ].join("\n");
    }
    // Models can't count bytes: the ruler shows the length, and a line that
    // is too long is sent back with the cut marked.
    const conversation = [`${this.renderLines(context)}\n${task}`];
    let best: string | null = null;
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const reply = await this.summarize(conversation, this.abort.signal);
      const line = reply.trim().replace(/\s*\n\s*/g, " ");
      if (line === "") throw new Error("The compaction model returned nothing");
      if (best === null || bytes(line) < bytes(best)) best = line;
      if (bytes(line) <= LINE_BYTES) break;
      conversation.push(line, tooLong(line));
    }
    // A few bytes over is fine: the view measures real sizes.
    return best!;
  }
}
