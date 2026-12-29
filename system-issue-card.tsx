import { useState, type ComponentType } from "react";
import { systemIssueSource, type ParsedSystemIssue } from "./system-issue";

// Mix into BB's foreground so a theme override also sets the contrast.
const issueStyles = {
  inefficiency: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#dc8700)]",
    icon: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  },
  friction: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#f43f5e)]",
    icon: <path d="M9 3h6l6 6v6l-6 6H9l-6-6V9z M12 8v5m0 3h.01" />,
  },
  architecture: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#9654ff)]",
    icon: <path d="m12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5" />,
  },
  pipeline: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#009c91)]",
    icon: <><circle cx="5" cy="6" r="3" /><circle cx="19" cy="18" r="3" />
      <path d="M8 6h8a3 3 0 0 1 0 6H8a3 3 0 0 0 0 6h8" /></>,
  },
  tooling: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#2684ff)]",
    icon: <path d="M21 7a6 6 0 0 1-7.7 7.7l-6 6a2.8 2.8 0 0 1-4-4l6-6A6 6 0 0 1 17 3l-4 4 4 4z" />,
  },
  other: {
    tone: "text-[color:color-mix(in_srgb,var(--foreground)_60%,#75869e)]",
    icon: <><circle cx="12" cy="12" r="9" /><path d="M12 8h.01 M12 12v4" /></>,
  },
};

export function SystemIssueCard({
  issue, openThread, Markdown,
}: {
  issue: ParsedSystemIssue;
  openThread: (id: string) => void;
  Markdown: ComponentType<{ content: string }>;
}) {
  const { tone, icon } = Object.hasOwn(issueStyles, issue.kind)
    ? issueStyles[issue.kind as keyof typeof issueStyles]
    : issueStyles.other;
  const [open, setOpen] = useState(false);
  const { fields, extra } = systemIssueSource(issue);
  const { reporter, system, thread, project, provider, owner } = fields;
  const source = reporter || thread || project;
  const area = system === "watcher" && reporter?.startsWith("Watcher") ? null : system;
  const rows = [
    ["Thread", reporter && thread],
    ["Project", (reporter || thread) && project],
    ["Provider", provider],
    ["Owner ID", owner],
  ].filter(([, value]) => value);
  const expandable = issue.details || rows.length || extra.length;
  const action = "min-h-11 px-4 text-sm font-medium hover:bg-muted focus-visible:outline-offset-[-3px]";

  return (
    <article className="min-w-0 max-w-full self-stretch overflow-hidden rounded-xl border border-border bg-background text-sm text-foreground [overflow-wrap:anywhere]">
      <div className="space-y-1 px-4 py-3">
        <div className="text-xs font-medium text-muted-foreground">
          <span className={`inline-flex max-w-full items-center gap-1.5 align-middle font-semibold ${tone}`}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"
              fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
              strokeLinejoin="round" className="shrink-0">
              {icon}
            </svg>
            <span className="min-w-0">{issue.kind.charAt(0).toUpperCase() + issue.kind.slice(1)}</span>
          </span>
          {area && ` · ${area}`}
        </div>
        <h3 className="text-sm font-semibold leading-5">{issue.summary}</h3>
        {source && <p className="text-xs leading-5 text-muted-foreground">{source}</p>}
      </div>
      <div className="flex flex-wrap items-center justify-between border-t border-border/70">
        {expandable ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
            className={`${action} text-muted-foreground hover:text-foreground`}>
            {open ? "Hide details" : "Show details"}
          </button>
        ) : null}
        <button type="button" onClick={() => openThread(issue.threadId)}
          className={`${action} ml-auto text-[color:color-mix(in_srgb,var(--foreground)_55%,#2684ff)]`}>
          Open thread
        </button>
      </div>
      {open && (
        <div className="min-w-0 space-y-3 border-t border-border/70 px-4 py-3">
          {issue.details && (
            <div className="min-w-0 overflow-x-auto [&_pre]:whitespace-pre-wrap [&_code]:whitespace-pre-wrap [&_img]:max-w-full">
              <Markdown content={issue.details} />
            </div>
          )}
          {rows.length > 0 && (
            <dl className="space-y-1 text-xs">
              {rows.map(([key, value]) => (
                <div key={key} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2">
                  <dt className="text-muted-foreground">{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {extra.map((line, i) => <p key={i} className="text-xs">{line}</p>)}
        </div>
      )}
    </article>
  );
}
