// --- Specialists at work ---
// One quiet count in a sage's header while specialists it handed work to run,
// and for a short while after; nothing at all otherwise. Hovering or focusing
// the count opens a card listing each run under the chat it is attached to.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import * as HoverCard from "@radix-ui/react-hover-card";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import type { ListedSage as Sage, SpecialistRun } from "./server";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { toSage } from "./navigation";
import { sageColor, type PaletteColors } from "./palette";
import { usePalette, usePaletteStyle } from "./palette-context";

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips a redundant leading `<specialist>:` or `<specialist> - ` prefix from
 * a specialist thread's generated title since the specialist name is already
 * shown on the row above it.
 */
export function formatRunTaskTitle(
  specialistName: string,
  title: string | null | undefined,
): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const prefix = new RegExp(
    `^@?${escapeRegExp(specialistName)}\\s*[:\\-–—]\\s*`,
    "i",
  );
  const stripped = trimmed.replace(prefix, "").trim();
  return stripped || trimmed;
}

function runDuration(run: SpecialistRun, now: number): string {
  const elapsed = duration(
    run.endedAt === null ? now - run.startedAt : run.endedAt - run.startedAt,
  );
  return run.status === "failed" ? `failed · ${elapsed}` : elapsed;
}

function RunMark({ status }: { status: SpecialistRun["status"] }) {
  if (status === "running") {
    return (
      <span
        aria-label="running"
        className="size-1.5 shrink-0 animate-pulse rounded-full"
        style={{ backgroundColor: sageColor.solid("warning") }}
      />
    );
  }
  return status === "done" ? (
    <span
      aria-label="done"
      className="shrink-0 text-[11px]"
      style={{ color: sageColor.text("success") }}
    >
      ✓
    </span>
  ) : (
    <span
      aria-label="failed"
      className="shrink-0 text-[11px]"
      style={{ color: sageColor.text("danger") }}
    >
      ✕
    </span>
  );
}

const CONTENT_CLASS =
  "z-50 flex max-h-96 w-80 max-w-[calc(100vw-1rem)] flex-col gap-2.5 overflow-y-auto rounded-lg border border-border bg-popover p-2 text-xs text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";
const CHAT_CLASS =
  "flex min-w-0 items-center gap-1.5 px-2 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground";

/** One chat's runs: a header naming the chat, then a row per specialist. */
function ChatRuns({
  chat,
  runs,
  now,
  palette,
  liveTitles,
}: {
  chat: ReactNode;
  runs: SpecialistRun[];
  now: number;
  palette: PaletteColors;
  liveTitles: Record<string, string | null>;
}) {
  const navigate = useBbNavigate();
  const specialistStyle = { color: palette.secondary };
  return (
    <section className="flex flex-col gap-1 border-t border-border/50 pt-2 first:border-t-0 first:pt-0">
      {chat}
      <ul className="flex flex-col divide-y divide-border/40">
        {runs.map((run) => {
          const taskTitle = formatRunTaskTitle(
            run.name,
            liveTitles[run.threadId] ?? run.title,
          );
          return (
            <li key={run.threadId} className="py-0.5 first:pt-0 last:pb-0">
              <button
                type="button"
                onClick={() => navigate.toThread(run.threadId)}
                className="flex w-full min-w-0 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/70 focus-visible:bg-accent focus-visible:outline-none"
              >
                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <RunMark status={run.status} />
                    <span
                      className="truncate text-xs font-semibold tracking-tight text-foreground"
                      style={specialistStyle}
                    >
                      {run.name}
                    </span>
                  </span>
                  <span
                    className={`shrink-0 font-mono text-[11px] tabular-nums ${
                      run.status === "failed" ? "" : "text-muted-foreground/80"
                    }`}
                    style={
                      run.status === "failed"
                        ? { color: sageColor.text("danger") }
                        : undefined
                    }
                  >
                    {runDuration(run, now)}
                  </span>
                </span>
                {taskTitle ? (
                  <span
                    data-specialist-title=""
                    className="line-clamp-2 w-full pl-3 text-[12.5px] font-medium leading-snug text-foreground"
                  >
                    {taskTitle}
                  </span>
                ) : null}
                <span
                  data-specialist-model=""
                  className="w-full truncate pl-3 text-[11px] text-muted-foreground/70"
                >
                  {run.model ?? "default model"}
                </span>
                {run.chain ? (
                  <span
                    data-specialist-chain=""
                    className="w-full truncate pl-3 text-[11px] text-muted-foreground/85"
                  >
                    {run.chain.remaining.length > 0
                      ? `step ${run.chain.step}/${run.chain.total} · next: ${run.chain.remaining.join(" → ")}`
                      : `step ${run.chain.step}/${run.chain.total}`}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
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
  palette: paletteOverride,
}: {
  sage: Sage;
  /** A lead's open acolytes; none for an acolyte. */
  acolytes: Sage[];
  /** Optional palette overrides (primarily for tests). */
  palette?: Partial<PaletteColors>;
}) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const portalScopeProps = usePortalScopeProps();
  const contextPalette = usePalette();
  const paletteStyle = usePaletteStyle();
  const [now, setNow] = useState(Date.now);
  const [liveTitles, setLiveTitles] = useState<Record<string, string | null>>(
    {},
  );
  const own = recentRuns(sage.specialists, now);
  const nested = acolytes
    .map((acolyte) => ({
      acolyte,
      runs: recentRuns(acolyte.specialists, now),
    }))
    .filter((each) => each.runs.length > 0);
  const allRuns = [...own, ...nested.flatMap((each) => each.runs)];
  const total = allRuns.length;
  const runIdsKey = allRuns.map((run) => run.threadId).join(",");

  const refreshTitles = useCallback(() => {
    if (!runIdsKey || !sdk?.threads?.get) return;
    const ids = runIdsKey.split(",");
    void Promise.allSettled(
      ids.map((threadId) =>
        Promise.resolve().then(() => sdk.threads.get({ threadId })),
      ),
    ).then((results) => {
      const next: Record<string, string | null> = {};
      let any = false;
      results.forEach((result, index) => {
        if (result.status === "fulfilled" && result.value) {
          next[ids[index]!] = result.value.title ?? null;
          any = true;
        }
      });
      if (any) setLiveTitles((prev) => ({ ...prev, ...next }));
    });
  }, [runIdsKey, sdk]);

  // Ticks only while something shows: elapsed times and the linger window.
  useEffect(() => {
    if (total === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [total]);

  if (total === 0) return null;
  const palette: PaletteColors = { ...contextPalette, ...paletteOverride };
  const sectionStyle = { color: palette.primary };
  const working = allRuns.some((run) => run.status === "running");

  return (
    <HoverCard.Root
      openDelay={150}
      closeDelay={150}
      onOpenChange={(open) => {
        if (open) refreshTitles();
      }}
    >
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
          style={paletteStyle}
        >
          {own.length === 0 ? null : (
            <ChatRuns
              runs={own}
              now={now}
              palette={palette}
              liveTitles={liveTitles}
              chat={
                <div className={CHAT_CLASS} style={sectionStyle}>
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
              palette={palette}
              liveTitles={liveTitles}
              chat={
                <button
                  type="button"
                  title={`Open ${acolyte.name}`}
                  onClick={() => toSage(navigate, acolyte.id)}
                  className={`${CHAT_CLASS} self-start rounded transition-colors hover:opacity-80 focus-visible:outline-none`}
                  style={sectionStyle}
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
