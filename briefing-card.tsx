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
import { badgeToneStyle, sageColor, type PaletteRole } from "./palette";

interface StatusStyle {
  label: string;
  role: PaletteRole;
  strength?: "normal" | "strong";
  pulse?: boolean;
}

const BRIEFING_STATUS: Record<BriefingStatus, StatusStyle> = {
  working: {
    label: "Working",
    role: "warning",
    pulse: true,
  },
  needs_input: {
    label: "Needs input",
    role: "warning",
    strength: "strong",
  },
  ready: {
    label: "Ready",
    role: "success",
  },
  blocked: {
    label: "Blocked",
    role: "danger",
    strength: "strong",
  },
};

const ITEM_STATUS: Record<
  BriefingItemStatus,
  { label: string; role?: PaletteRole; pulse?: boolean; showText?: boolean }
> = {
  pending: { label: "pending" },
  working: { label: "working", role: "warning", pulse: true },
  done: { label: "done", role: "success" },
  blocked: {
    label: "blocked",
    role: "warning",
    showText: true,
  },
  failed: {
    label: "failed",
    role: "danger",
    showText: true,
  },
};

const CHECK_STATUS: Record<
  BriefingCheckStatus,
  { symbol: string; role?: PaletteRole; strength?: "normal" | "strong" }
> = {
  pass: {
    symbol: "✓",
    role: "success",
  },
  fail: {
    symbol: "✕",
    role: "danger",
    strength: "strong",
  },
  running: {
    symbol: "◔",
    role: "warning",
  },
  skipped: {
    symbol: "○",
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

export type BriefingLinkKind =
  | "thread"
  | "video"
  | "image"
  | "audio"
  | "pr"
  | "doc"
  | "code"
  | "folder"
  | "file"
  | "external";

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v|ogv)$/iu;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|svg|avif|bmp|ico|tiff?)$/iu;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/iu;
const DOC_EXT = /\.(md|mdx|txt|pdf|rst|docx?|rtf)$/iu;
const CODE_EXT =
  /\.(tsx?|jsx?|mjs|cjs|py|rs|go|c|h|cpp|hpp|cs|java|kt|swift|rb|php|json|ya?ml|toml|css|scss|html?|sh|zsh|bash|sql|xml|ini|cfg|uasset|blend|fbx)$/iu;
const VIDEO_HOSTS = new Set([
  "youtube.com",
  "youtu.be",
  "vimeo.com",
  "loom.com",
  "www.youtube.com",
  "m.youtube.com",
  "www.vimeo.com",
  "www.loom.com",
]);

function inferExtensionKind(pathname: string): BriefingLinkKind | null {
  const cleaned = pathname.replace(/[?#].*$/u, "").replace(/:\d+(?::\d+)?$/u, "");
  if (VIDEO_EXT.test(cleaned)) return "video";
  if (IMAGE_EXT.test(cleaned)) return "image";
  if (AUDIO_EXT.test(cleaned)) return "audio";
  if (DOC_EXT.test(cleaned)) return "doc";
  if (CODE_EXT.test(cleaned)) return "code";
  return null;
}

export function inferLinkKind(link: BriefingLink): BriefingLinkKind {
  if (link.threadId !== undefined) return "thread";
  if (link.url !== undefined) {
    try {
      const parsed = new URL(link.url);
      if (/\/(pull|merge_requests)\/\d+/u.test(parsed.pathname)) return "pr";
      if (VIDEO_HOSTS.has(parsed.hostname.toLowerCase())) return "video";
      const extKind = inferExtensionKind(parsed.pathname);
      if (extKind !== null) return extKind;
    } catch {
      // Fall through to generic external link.
    }
    return "external";
  }
  if (link.path !== undefined) {
    if (/[\\/]+$/u.test(link.path)) return "folder";
    const extKind = inferExtensionKind(link.path);
    return extKind ?? "file";
  }
  return "external";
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

const LINK_ICON_CLASS = "size-3 shrink-0 text-muted-foreground";

const CHIP_CLASS = [
  "inline-flex max-w-full sm:max-w-60 items-center gap-1.5 rounded-md border border-border/75",
  "bg-muted/35 px-2 py-0.5 text-[11px] font-medium text-foreground/90 transition-colors hover:bg-muted",
].join(" ");

const PATH_CHIP_CLASS = [
  "inline-flex max-w-full sm:max-w-60 items-center gap-1.5 rounded-md border border-border/65",
  "bg-muted/25 px-2 py-0.5 font-mono text-[11px] text-muted-foreground",
].join(" ");

const SECTION_LABEL_CLASS =
  "text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80";

const CARD_CLASS = [
  "min-w-0 overflow-hidden rounded-xl border border-border",
  "bg-card text-card-foreground shadow-xs",
].join(" ");

const PILL_BASE =
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";

const NEEDS_YOU_HEADING = [
  "mb-2 flex items-center gap-1.5 text-[10px] font-semibold",
  "uppercase tracking-wider",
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
  "mb-2 flex items-center justify-between gap-2 text-[10px]",
  "font-semibold uppercase tracking-wider text-muted-foreground/80",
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
    <div className="border-t border-border/60 px-4 py-3">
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

function LinkKindIcon({ kind }: { kind: BriefingLinkKind }) {
  switch (kind) {
    case "thread":
      return <Icon name="MessageSquare" className={LINK_ICON_CLASS} />;
    case "video":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          data-link-icon="video"
          className={LINK_ICON_CLASS}
        >
          <path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" />
          <rect x="2" y="6" width="14" height="12" rx="2" />
        </svg>
      );
    case "image":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          data-link-icon="image"
          className={LINK_ICON_CLASS}
        >
          <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </svg>
      );
    case "audio":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          data-link-icon="audio"
          className={LINK_ICON_CLASS}
        >
          <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
          <path d="M16 9a5 5 0 0 1 0 6" />
          <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
        </svg>
      );
    case "pr":
      return <Icon name="GitPullRequest" className={LINK_ICON_CLASS} />;
    case "doc":
      return <Icon name="FileText" className={LINK_ICON_CLASS} />;
    case "code":
      return <Icon name="Code" className={LINK_ICON_CLASS} />;
    case "folder":
      return <Icon name="Folder" className={LINK_ICON_CLASS} />;
    case "file":
      return <Icon name="File" className={LINK_ICON_CLASS} />;
    case "external":
      return <Icon name="ExternalLink" className={LINK_ICON_CLASS} />;
  }
}

function BriefingLinkChip({
  link,
  threadLabel,
}: {
  link: BriefingLink;
  threadLabel?: string;
}) {
  const navigate = useBbNavigate();
  const kind = inferLinkKind(link);
  if (link.threadId !== undefined) {
    const id = link.threadId;
    const text = link.label === "Thread" && threadLabel ? threadLabel : link.label;
    return (
      <button
        type="button"
        onClick={() => navigate.toThread(id)}
        data-link-kind={kind}
        className={CHIP_CLASS}
      >
        <LinkKindIcon kind={kind} />
        <span className="truncate">{text}</span>
      </button>
    );
  }
  if (link.url !== undefined && isSafeExternalUrl(link.url)) {
    return (
      <UrlLink href={link.url} data-link-kind={kind} className={CHIP_CLASS}>
        <LinkKindIcon kind={kind} />
        <span className="truncate">{link.label}</span>
      </UrlLink>
    );
  }
  if (link.path !== undefined) {
    const display = link.label !== link.path ? link.label : pathDisplayName(link.path);
    return (
      <code className={PATH_CHIP_CLASS} data-link-kind={kind} title={link.path}>
        <LinkKindIcon kind={kind} />
        <span className="truncate">{display}</span>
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
    <div className="border-t border-border/60 px-4 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`mr-1 ${SECTION_LABEL_CLASS}`}>
          Checks
        </span>
        {checks.map((check, index) => {
          const style = CHECK_STATUS[check.status];
          return (
            <span
              key={`${check.name}-${index}`}
              title={check.detail}
              className={`${PILL_BASE} ${style.role ? "" : "border-border bg-muted/50 text-muted-foreground"}`}
              style={
                style.role
                  ? badgeToneStyle(style.role, style.strength)
                  : undefined
              }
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
    <div className="border-t border-border/60 bg-muted/20 px-4 py-2">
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
    <li className="flex items-start gap-2.5 py-2.5 first:pt-0 last:pb-0">
      <span
        aria-label={itemStyle.label}
        title={itemStyle.label}
        className={`mt-1.5 size-2 shrink-0 rounded-full ${itemStyle.pulse ? "animate-pulse" : ""} ${itemStyle.role ? "" : "bg-muted-foreground/40"}`}
        style={
          itemStyle.role
            ? { backgroundColor: sageColor.solid(itemStyle.role) }
            : undefined
        }
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug">
          <span className="min-w-0 break-words text-[13px] font-semibold text-foreground">
            {item.name}
          </span>
          {itemStyle.showText && itemStyle.role ? (
            <span
              className="shrink-0 text-[10.5px] font-semibold uppercase tracking-wide"
              style={{ color: sageColor.text(itemStyle.role) }}
            >
              {itemStyle.label}
            </span>
          ) : null}
        </div>
        {item.summary !== "" ? (
          <div className="text-xs leading-relaxed text-muted-foreground">
            {renderInline(item.summary)}
          </div>
        ) : null}
        {links.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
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
      <div className="flex flex-col gap-2 bg-muted/15 px-4 py-3.5">
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <h3 className="min-w-0 break-words text-base font-semibold leading-snug tracking-tight text-foreground">
              {data.title}
            </h3>
            {briefing.updateCount > 1 ? (
              <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
                v{briefing.updateCount}
              </span>
            ) : null}
          </div>
          <span
            className={`shrink-0 gap-1.5 ${PILL_BASE}`}
            style={badgeToneStyle(statusStyle.role, statusStyle.strength)}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${statusStyle.pulse ? "animate-pulse" : ""}`}
              style={{ backgroundColor: sageColor.solid(statusStyle.role) }}
            />
            {statusStyle.label}
          </span>
        </div>

        {data.summary ? (
          <div className="text-[13px] leading-relaxed text-muted-foreground">
            {renderInline(data.summary)}
          </div>
        ) : null}

        {progress !== null ? (
          <div className="flex items-center gap-2.5 pt-1">
            <div
              role="progressbar"
              aria-valuenow={progress.done}
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-label={progress.label ?? "Briefing progress"}
              className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full transition-[width]"
                style={{
                  width: `${progress.percent}%`,
                  backgroundColor: sageColor.solid("success"),
                }}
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
          className="border-t border-border/60 border-l-2 px-4 py-3"
          style={{
            borderLeftColor: sageColor.softBorder("warning", 70),
            backgroundColor: sageColor.softBg("warning", 5),
          }}
        >
          <div
            className={NEEDS_YOU_HEADING}
            style={{ color: sageColor.text("warning") }}
          >
            <Icon name="AlertCircle" className="size-3.5 shrink-0" />
            Needs you
          </div>
          <ol className="list-decimal space-y-1.5 pl-4 text-[13px] leading-relaxed text-foreground">
            {data.needsYou.map((question, index) => (
              <li key={index} className="min-w-0">
                {renderInline(question)}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {data.items.length > 0 ? (
        <div className="border-t border-border/60 px-4 py-3">
          <div className={`mb-2.5 ${SECTION_LABEL_CLASS}`}>
            Workstreams
          </div>
          <ul className="divide-y divide-border/50">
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
