// The sage chat's outbox: messages the user sent that the chat has not
// logged yet. Kept apart from app.tsx so its bookkeeping is testable.

/** What the outbox needs of a queued message. */
export interface OutboxItem {
  requestId: string;
  /** The chat's size when it was sent: its log row lands at or after it. */
  after: number;
  /** Why it could not be sent, once it could not: it has no log row. */
  error: string | null;
  /**
   * Steered into the turn already on the page: bb's ThreadChat shows it, so
   * the outbox hides it, yet it keeps its place until its log row lands, so
   * that row is never taken for a later message's.
   */
  landed: boolean;
  /**
   * A steer into the turn on the page, held back for `STEER_SHOW_DELAY_MS`:
   * ThreadChat usually draws it first, so it never flashes as `Sending…`.
   * An error always shows.
   */
  delayed: boolean;
}

/** How long a steer into the shown turn waits before showing as sending. */
export const STEER_SHOW_DELAY_MS = 150;

/**
 * Whether a message sent now steers into the running turn the page shows,
 * so its outbox item is held back for `STEER_SHOW_DELAY_MS`.
 */
export function isSteeringShown(
  sage: { running: boolean; threadId: string | null },
  shownThreadId: string | null | undefined,
): boolean {
  return (
    sage.running && sage.threadId !== null && sage.threadId === shownThreadId
  );
}

/** Applies `patch` to the item `requestId`; returns `items` if it is gone. */
export function updateOutboxItem<T extends OutboxItem>(
  items: T[],
  requestId: string,
  patch: Partial<OutboxItem>,
): T[] {
  if (!items.some((item) => item.requestId === requestId)) return items;
  return items.map((item) =>
    item.requestId === requestId ? { ...item, ...patch } : item,
  );
}

/**
 * What the outbox shows: not landed steers, nor held-back ones still
 * sending; with the server's error on the message it marked unsent.
 */
export function visibleOutboxItems<T extends OutboxItem>(
  items: T[],
  unsent: { requestId: string; error: string } | null | undefined,
): T[] {
  return items
    .filter((item) => !item.landed)
    .map((item) =>
      item.error === null && unsent?.requestId === item.requestId
        ? { ...item, error: unsent.error }
        : item,
    )
    .filter((item) => !item.delayed || item.error !== null);
}

/** What the chat has logged, as far as the outbox cares. */
export interface LoggedMessage {
  i: number;
  kind: string;
}

/**
 * Takes logged user messages off the outbox, oldest first, one row each.
 * Unsent messages (failed here, or `unsentId` failed on the server after
 * the send answered) have no row and are skipped. A row is matched once:
 * the messages left move past the last row matched, so a refetch of the
 * same rows never clears them. Returns `items` itself when nothing changed.
 */
export function reconcileOutbox<T extends OutboxItem>(
  items: T[],
  messages: readonly LoggedMessage[],
  unsentId?: string | null,
): T[] {
  const rows = messages
    .filter((message) => message.kind === "user")
    .map((message) => message.i)
    .sort((a, b) => a - b);
  let floor = -Infinity;
  const cleared = new Set<T>();
  for (const item of items) {
    const unsent =
      item.error !== null || (!item.landed && item.requestId === unsentId);
    if (unsent) continue;
    const row = rows.find((i) => i >= item.after && i > floor);
    if (row === undefined) break;
    floor = row;
    cleared.add(item);
  }
  if (cleared.size === 0) return items;
  return items
    .filter((item) => !cleared.has(item))
    .map((item) => (item.after > floor ? item : { ...item, after: floor + 1 }));
}

/**
 * Whether a send went into the running turn the page already shows, where
 * bb's ThreadChat draws it at once. A send that started a turn has a new
 * thread, and one still pending may yet fail.
 */
export function steeredIntoShown(
  result: {
    pending: boolean;
    sage: { running: boolean; threadId: string | null };
  },
  shownThreadId: string | null | undefined,
): boolean {
  return !result.pending && isSteeringShown(result.sage, shownThreadId);
}

/**
 * What a send's answer changes of its item: a steer ThreadChat now draws
 * lands; anything else stops being held back, so it shows as sending now.
 */
export function sentPatch(
  result: {
    pending: boolean;
    sage: { running: boolean; threadId: string | null };
  },
  shownThreadId: string | null | undefined,
): Partial<OutboxItem> {
  return steeredIntoShown(result, shownThreadId)
    ? { landed: true, delayed: false }
    : { delayed: false };
}
