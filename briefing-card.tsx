import { useCallback, useState, type ReactNode } from "react";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_usePluginId as usePluginId,
  UrlLink,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import {
  briefingMediaUrl,
  resolveProgress,
  type Briefing,
  type BriefingCheck,
  type BriefingCheckStatus,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingLink,
  type BriefingMedia,
  type BriefingStatus,
  type TranscriptMessage,
} from "./briefing-contract";
interface StatusStyle {
  label: string;
  badgeClass: string;
  dotClass: string;
}

const BRIEFING_STATUS: Record<BriefingStatus, StatusStyle> = {
  working: {
    label: "Working",
    badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
    dotClass: "bg-amber-500 animate-pulse",
  },
  needs_input: {
    label: "Needs input",
    badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    dotClass: "bg-amber-500",
  },
  ready: {
    label: "Ready",
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    dotClass: "bg-emerald-500",
  },
  blocked: {
    label: "Blocked",
    badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
  },
};

const ITEM_STATUS: Record<BriefingItemStatus, { label: string; dotClass: string }> = {
  pending: { label: "pending", dotClass: "bg-muted-foreground/40" },
  working: { label: "working", dotClass: "bg-amber-500 animate-pulse" },
  done: { label: "done", dotClass: "bg-emerald-500" },
  blocked: { label: "blocked", dotClass: "bg-amber-500" },
  failed: { label: "failed", dotClass: "bg-destructive" },
};

const CHECK_STATUS: Record<
  BriefingCheckStatus,
  { symbol: string; pillClass: string }
> = {
  pass: {
    symbol: "✓",
    pillClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  },
  fail: {
    symbol: "✕",
    pillClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  running: {
    symbol: "◔",
    pillClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  },
  skipped: {
    symbol: "○",
    pillClass: "border-border bg-muted/50 text-muted-foreground",
  },
};

function isSafeExternalUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

function externalLinkLabel(url: string): string {
  const prMatch = /\/pull\/(\d+)/u.exec(url);
  if (prMatch !== null) return `PR #${prMatch[1]}`;
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return "Link";
  }
}

function pathDisplayName(path: string): string {
  const clean = path.replace(/\/+$/u, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function itemLinks(item: BriefingItem): BriefingLink[] {
  const links: BriefingLink[] = [];
  if (item.threadId !== undefined) {
    links.push({ label: "Thread", threadId: item.threadId });
  }
  if (item.url !== undefined) {
    links.push({ label: externalLinkLabel(item.url), url: item.url });
  }
  for (const extra of item.links) {
    const dupThread =
      extra.threadId !== undefined &&
      links.some((existing) => existing.threadId === extra.threadId);
    const dupUrl =
      extra.url !== undefined &&
      links.some((existing) => existing.url === extra.url);
    if (!dupThread && !dupUrl) links.push(extra);
  }
  return links;
}
const CHIP_CLASS = [
  "inline-flex max-w-44 items-center gap-1 rounded border border-border/80",
  "bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted",
].join(" ");

const PATH_CHIP_CLASS = [
  "inline-flex max-w-52 items-center truncate rounded border border-border/70",
  "bg-muted/30 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground",
].join(" ");

const CARD_CLASS = [
  "min-w-0 overflow-hidden rounded-xl border border-border",
  "bg-card text-card-foreground shadow-xs",
].join(" ");

const PILL_BASE =
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";

const NEEDS_YOU_HEADING = [
  "mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold",
  "uppercase tracking-wide text-amber-600 dark:text-amber-400",
].join(" ");

const TOGGLE_CLASS =
  "inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground";

const MEDIA_THUMB_CLASS = [
  "group relative flex min-w-24 max-w-36 shrink-0 cursor-pointer flex-col",
  "overflow-hidden rounded-lg border border-border/80 bg-muted/30 text-left",
  "transition-colors hover:border-foreground/30 focus-visible:outline-none",
  "focus-visible:ring-2 focus-visible:ring-ring",
].join(" ");

const MEDIA_FRAME_CLASS =
  "relative flex h-24 w-full items-center justify-center overflow-hidden bg-muted/40";

const MEDIA_HEADER_CLASS = [
  "mb-1.5 flex items-center justify-between gap-2 text-[11px]",
  "font-medium uppercase tracking-wide text-muted-foreground",
].join(" ");

const MEDIA_CAPTION_CLASS = [
  "w-full max-w-36 truncate border-t border-border/50 px-1.5 py-1",
  "text-[11px] text-muted-foreground group-hover:text-foreground",
].join(" ");

const MEDIA_PLAY_OVERLAY_CLASS = [
  "absolute inset-0 flex items-center justify-center bg-black/25",
  "transition-colors group-hover:bg-black/35",
].join(" ");

const MEDIA_PLAY_BADGE_CLASS =
  "flex size-7 items-center justify-center rounded-full bg-black/65 text-white shadow-sm";

function MediaPreview({
  item,
  src,
  label,
}: {
  item: BriefingMedia;
  src: string;
  label: string;
}) {
  if (item.kind !== "video") {
    return (
      <img
        src={src}
        alt={label}
        loading="lazy"
        className="max-h-24 max-w-36 h-auto w-auto object-contain"
      />
    );
  }
  return (
    <>
      <video
        src={src}
        muted
        playsInline
        preload="metadata"
        className="max-h-24 max-w-36 h-auto w-auto object-contain pointer-events-none"
      />
      <span aria-hidden="true" className={MEDIA_PLAY_OVERLAY_CLASS}>
        <span className={MEDIA_PLAY_BADGE_CLASS}>
          <Icon name="Play" className="size-3.5 translate-x-[1px]" />
        </span>
      </span>
    </>
  );
}

function MediaThumb({
  item,
  src,
  onOpen,
}: {
  item: BriefingMedia;
  src: string;
  onOpen: () => void;
}) {
  const label = item.caption || item.filename;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open ${item.kind}: ${label}`}
      title={label}
      className={MEDIA_THUMB_CLASS}
    >
      <div className={MEDIA_FRAME_CLASS}>
        <MediaPreview item={item} src={src} label={label} />
      </div>
      <span className={MEDIA_CAPTION_CLASS}>{label}</span>
    </button>
  );
}

function MediaStrip({
  sageId,
  media,
}: {
  sageId: string;
  media: readonly BriefingMedia[];
}) {
  const pluginId = usePluginId();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const count = media.length;
  const active =
    activeIndex !== null && activeIndex >= 0 && activeIndex < count
      ? media[activeIndex]!
      : null;

  const onClose = useCallback(() => setActiveIndex(null), []);
  const onPrevious = useCallback(() => {
    setActiveIndex((current) =>
      current === null || count === 0 ? null : (current - 1 + count) % count,
    );
  }, [count]);
  const onNext = useCallback(() => {
    setActiveIndex((current) =>
      current === null || count === 0 ? null : (current + 1) % count,
    );
  }, [count]);

  const activeSrc =
    active !== null ? briefingMediaUrl(pluginId, sageId, active.id) : null;
  const activeTitle = active !== null ? (active.caption || active.filename) : "";
  const navigationStatus =
    active !== null
      ? count > 1
        ? `${activeIndex! + 1} / ${count} — ${activeTitle}`
        : activeTitle
      : undefined;

  return (
    <div className="border-t border-border/60 px-3.5 py-2.5">
      <div className={MEDIA_HEADER_CLASS}>
        <span>Media ({count})</span>
        <span className="font-normal normal-case">Click to inspect</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {media.map((item, index) => (
          <MediaThumb
            key={`${item.id}-${index}`}
            item={item}
            src={briefingMediaUrl(pluginId, sageId, item.id)}
            onOpen={() => setActiveIndex(index)}
          />
        ))}
      </div>
      <ImageLightbox
        isOpen={active !== null}
        imageSrc={activeSrc}
        imageAlt={activeTitle}
        title={activeTitle}
        mediaType={active?.kind ?? "image"}
        hasMultipleImages={count > 1}
        onPrevious={count > 1 ? onPrevious : undefined}
        onNext={count > 1 ? onNext : undefined}
        navigationStatus={navigationStatus}
        onClose={onClose}
      />
    </div>
  );
}

function BriefingLinkChip({
  link,
  threadLabel,
}: {
  link: BriefingLink;
  threadLabel?: string;
}) {
  const navigate = useBbNavigate();
  if (link.threadId !== undefined) {
    const id = link.threadId;
    const text = link.label === "Thread" && threadLabel ? threadLabel : link.label;
    return (
      <button
        type="button"
        onClick={() => navigate.toThread(id)}
        className={CHIP_CLASS}
      >
        <Icon name="CornerDownRight" className="size-3 shrink-0 text-muted-foreground" />
        <span className="truncate">{text}</span>
      </button>
    );
  }
  if (link.url !== undefined && isSafeExternalUrl(link.url)) {
    return (
      <UrlLink href={link.url} className={CHIP_CLASS}>
        <Icon name="ExternalLink" className="size-3 shrink-0 text-muted-foreground" />
        <span className="truncate">{link.label}</span>
      </UrlLink>
    );
  }
  if (link.path !== undefined) {
    const display = link.label !== link.path ? link.label : pathDisplayName(link.path);
    return (
      <code className={PATH_CHIP_CLASS} title={link.path}>
        {display}
      </code>
    );
  }
  return null;
}

function ChecksStrip({ checks }: { checks: readonly BriefingCheck[] }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetails = checks.some(
    (check) => check.detail !== undefined && check.detail !== "",
  );

  return (
    <div className="border-t border-border/60 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Checks
        </span>
        {checks.map((check, index) => {
          const style = CHECK_STATUS[check.status];
          return (
            <span
              key={`${check.name}-${index}`}
              title={check.detail}
              className={`${PILL_BASE} ${style.pillClass}`}
            >
              <span aria-hidden="true">{style.symbol}</span>
              <span>{check.name}</span>
            </span>
          );
        })}
        {hasDetails ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className={`ml-auto ${TOGGLE_CLASS}`}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              className="size-3"
            />
            {expanded ? "Hide details" : "Details"}
          </button>
        ) : null}
      </div>
      {expanded && hasDetails ? (
        <dl className="mt-2 space-y-1.5 border-t border-border/50 pt-2 text-xs">
          {checks.map((check, index) => {
            if (!check.detail) return null;
            const style = CHECK_STATUS[check.status];
            return (
              <div key={`${check.name}-detail-${index}`} className="flex gap-2">
                <dt className="shrink-0 font-medium text-foreground">
                  <span aria-hidden="true" className="mr-1">
                    {style.symbol}
                  </span>
                  {check.name}
                </dt>
                <dd className="min-w-0 text-muted-foreground">{check.detail}</dd>
              </div>
            );
          })}
        </dl>
      ) : null}
    </div>
  );
}

function RolledHistory({
  messages,
  updateCount,
  renderMessage,
}: {
  messages: readonly TranscriptMessage[];
  updateCount: number;
  renderMessage: (message: TranscriptMessage) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (messages.length === 0 && updateCount <= 1) return null;

  const reportCount = messages.filter((message) => message.kind === "work").length;
  const reportWord = reportCount === 1 ? "report" : "reports";
  const label =
    reportCount > 0
      ? `Updated from ${reportCount} ${reportWord}`
      : `Updated ${updateCount} times`;

  return (
    <div className="border-t border-border/60 bg-muted/20 px-3.5 py-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{label}</span>
        {messages.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className={`font-medium ${TOGGLE_CLASS}`}
          >
            <Icon
              name={open ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
            />
            {open ? "Hide history" : `Show history (${messages.length})`}
          </button>
        ) : null}
      </div>
      {open && messages.length > 0 ? (
        <div className="mt-2 flex flex-col gap-3 border-t border-border/50 pt-2 text-xs">
          {messages.map((message) => (
            <div key={message.i} className="min-w-0">
              {renderMessage(message)}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function WorkstreamRow({
  item,
  renderInline,
  threadLabels,
}: {
  item: BriefingItem;
  renderInline: (content: string) => ReactNode;
  threadLabels?: ReadonlyMap<string, string>;
}) {
  const itemStyle = ITEM_STATUS[item.status];
  const links = itemLinks(item);

  return (
    <li className="flex flex-col gap-1 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-label={itemStyle.label}
          title={itemStyle.label}
          className={`size-2 shrink-0 rounded-full ${itemStyle.dotClass}`}
        />
        <span className="font-medium text-foreground">{item.name}</span>
        <span className="text-[11px] text-muted-foreground">
          {itemStyle.label}
        </span>
        {links.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {links.map((link, linkIndex) => (
              <BriefingLinkChip
                key={`${link.label}-${linkIndex}`}
                link={link}
                threadLabel={
                  link.threadId !== undefined
                    ? threadLabels?.get(link.threadId)
                    : undefined
                }
              />
            ))}
          </div>
        ) : null}
      </div>
      {item.summary !== "" ? (
        <div className="pl-4 text-xs text-muted-foreground">
          {renderInline(item.summary)}
        </div>
      ) : null}
    </li>
  );
}

export interface BriefingCardProps {
  briefing: Briefing;
  rolledMessages: readonly TranscriptMessage[];
  renderInline: (content: string) => ReactNode;
  renderRolledMessage: (message: TranscriptMessage) => ReactNode;
  threadLabels?: ReadonlyMap<string, string>;
}

export function BriefingCard({
  briefing,
  rolledMessages,
  renderInline,
  renderRolledMessage,
  threadLabels,
}: BriefingCardProps) {
  const { data } = briefing;
  const statusStyle = BRIEFING_STATUS[data.status];
  const progress = resolveProgress(data);

  return (
    <section
      aria-label={`Briefing: ${data.title}`}
      data-briefing-id={briefing.id}
      className={CARD_CLASS}
    >
      <div className="flex flex-col gap-2 px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">
              {data.title}
            </h3>
            {briefing.updateCount > 1 ? (
              <span className="shrink-0 text-[11px] text-muted-foreground">
                v{briefing.updateCount}
              </span>
            ) : null}
          </div>
          <span className={`shrink-0 gap-1.5 ${PILL_BASE} ${statusStyle.badgeClass}`}>
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${statusStyle.dotClass}`}
            />
            {statusStyle.label}
          </span>
        </div>

        {data.summary ? (
          <div className="text-sm text-muted-foreground">
            {renderInline(data.summary)}
          </div>
        ) : null}

        {progress !== null ? (
          <div className="flex items-center gap-2.5 pt-0.5">
            <div
              role="progressbar"
              aria-valuenow={progress.done}
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-label={progress.label ?? "Briefing progress"}
              className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-emerald-500 transition-[width]"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
              {progress.done}/{progress.total}
              {progress.label ? ` · ${progress.label}` : ` (${progress.percent}%)`}
            </span>
          </div>
        ) : null}
      </div>

      {data.needsYou.length > 0 ? (
        <div
          role="region"
          aria-label="Needs your input"
          className="border-t border-border/60 border-l-2 border-l-amber-500/70 bg-muted/30 px-3.5 py-2.5"
        >
          <div className={NEEDS_YOU_HEADING}>
            <Icon name="AlertCircle" className="size-3.5 shrink-0" />
            Needs you
          </div>
          <ol className="list-decimal space-y-1 pl-4 text-sm text-foreground">
            {data.needsYou.map((question, index) => (
              <li key={index} className="min-w-0">
                {renderInline(question)}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {data.items.length > 0 ? (
        <div className="border-t border-border/60 px-3.5 py-2.5">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Workstreams
          </div>
          <ul className="space-y-2">
            {data.items.map((item, index) => (
              <WorkstreamRow
                key={`${item.name}-${index}`}
                item={item}
                renderInline={renderInline}
                threadLabels={threadLabels}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {data.changes.length > 0 ? (
        <div className="border-t border-border/60 px-3.5 py-2.5">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Changes
          </div>
          <ul className="list-disc space-y-1 pl-4 text-sm text-foreground">
            {data.changes.map((change, index) => (
              <li key={index} className="min-w-0">
                {renderInline(change)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {data.media.length > 0 ? (
        <MediaStrip sageId={briefing.sageId} media={data.media} />
      ) : null}

      {data.checks.length > 0 ? <ChecksStrip checks={data.checks} /> : null}

      <RolledHistory
        messages={rolledMessages}
        updateCount={briefing.updateCount}
        renderMessage={renderRolledMessage}
      />
    </section>
  );
}
