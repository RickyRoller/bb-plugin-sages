// --- Specialists at work ---
// One quiet count in a sage's header while specialists it handed work to run,
// and for a short while after; nothing at all otherwise. Hovering or focusing
// the count opens a card listing each run under the chat it is attached to.
import { useEffect, useState, type ReactNode } from "react";
import * as HoverCard from "@radix-ui/react-hover-card";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ListedSage as Sage, SpecialistRun } from "./server";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { toSage } from "./navigation";

/** How long a finished specialist stays on the line. */
const LINGER_MS = 30_000;

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** Running specialists and those finished within the linger window. */
const recentRuns = (runs: SpecialistRun[], now: number) =>
  runs.filter((run) => run.endedAt === null || now - run.endedAt < LINGER_MS);

function runTitle(run: SpecialistRun, now: number): string {
  const model = run.model ?? "default model";
  return run.endedAt === null
    ? `${model} · running ${duration(now - run.startedAt)}`
    : `${model} · ${run.status === "failed" ? "failed after" : "took"} ${duration(run.endedAt - run.startedAt)}`;
}

function RunMark({ status }: { status: SpecialistRun["status"] }) {
  if (status === "running") {
    return (
      <span
        aria-label="running"
        className="size-1.5 shrink-0 animate-pulse rounded-full bg-amber-500"
      />
    );
  }
  return status === "done" ? (
    <span aria-label="done" className="shrink-0 text-emerald-500">
      ✓
    </span>
  ) : (
    <span aria-label="failed" className="shrink-0 text-destructive">
      ✕
    </span>
  );
}

const CONTENT_CLASS =
  "z-50 flex max-h-80 w-72 flex-col gap-2 overflow-y-auto rounded-md border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";
const CHAT_CLASS =
  "flex min-w-0 items-center gap-1 px-1.5 pt-0.5 text-[11px] font-medium text-muted-foreground";

/** One chat's runs: a header naming the chat, then a row per specialist. */
function ChatRuns({
  chat,
  runs,
  now,
}: {
  chat: ReactNode;
  runs: SpecialistRun[];
  now: number;
}) {
  const navigate = useBbNavigate();
  return (
    <section className="flex flex-col gap-0.5">
      {chat}
      <ul className="flex flex-col">
        {runs.map((run) => (
          <li key={run.threadId}>
            <button
              type="button"
              onClick={() => navigate.toThread(run.threadId)}
              className="flex w-full min-w-0 flex-col items-start gap-0.5 rounded px-1.5 py-1 text-left hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none"
            >
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <RunMark status={run.status} />
                <span className="truncate font-medium">{run.name}</span>
              </span>
              <span className="w-full truncate pl-3 text-muted-foreground">
                {runTitle(run, now)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The specialists a sage is running, and for a lead, those its acolytes are
 * running too. Sits in the header, so it never shifts the chat.
 */
export function SpecialistsLine({
  sage,
  acolytes,
}: {
  sage: Sage;
  /** A lead's open acolytes; none for an acolyte. */
  acolytes: Sage[];
}) {
  const navigate = useBbNavigate();
  const portalScopeProps = usePortalScopeProps();
  const [now, setNow] = useState(Date.now);
  const own = recentRuns(sage.specialists, now);
  const nested = acolytes
    .map((acolyte) => ({
      acolyte,
      runs: recentRuns(acolyte.specialists, now),
    }))
    .filter((each) => each.runs.length > 0);
  const total =
    own.length + nested.reduce((sum, each) => sum + each.runs.length, 0);
  // Ticks only while something shows: elapsed times and the linger window.
  useEffect(() => {
    if (total === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [total]);
  if (total === 0) return null;
  const working = [...own, ...nested.flatMap((each) => each.runs)].some(
    (run) => run.status === "running",
  );
  return (
    <HoverCard.Root openDelay={150} closeDelay={150}>
      <HoverCard.Trigger asChild>
        <button
          type="button"
          role="status"
          className="flex min-w-0 shrink-0 cursor-default items-center gap-1.5 whitespace-nowrap rounded text-xs text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:text-foreground"
        >
          <Icon
            name={working ? "Spinner" : "Check"}
            className={`size-3 shrink-0 ${working ? "animate-spin" : ""}`}
          />
          {total} {total === 1 ? "specialist" : "specialists"}
        </button>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          {...portalScopeProps}
          data-sage-specialists=""
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={CONTENT_CLASS}
        >
          {own.length === 0 ? null : (
            <ChatRuns
              runs={own}
              now={now}
              chat={
                <div className={CHAT_CLASS}>
                  <Icon name="sages/sage" className="size-3 shrink-0" />
                  <span className="truncate">{sage.name}</span>
                </div>
              }
            />
          )}
          {nested.map(({ acolyte, runs }) => (
            <ChatRuns
              key={acolyte.id}
              runs={runs}
              now={now}
              chat={
                <button
                  type="button"
                  title={`Open ${acolyte.name}`}
                  onClick={() => toSage(navigate, acolyte.id)}
                  className={`${CHAT_CLASS} self-start rounded hover:text-foreground focus-visible:text-foreground focus-visible:outline-none`}
                >
                  <Icon name="GitBranch" className="size-3 shrink-0" />
                  <span className="truncate">{acolyte.name}</span>
                </button>
              }
            />
          ))}
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  );
}
