// --- Sage / Acolyte header switcher ---
// Lets the user tap the chat title in the header to jump between a lead sage
// and its open acolytes without opening the sidebar.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ListedSage as Sage } from "./server";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { toSage } from "./navigation";
import { sageColor, type PaletteRole } from "./palette";
import { usePaletteStyle } from "./palette-context";

type SwitcherStatus = "working" | "unread" | "error" | null;

const STATUS_DOT_ROLES: Record<
  Exclude<SwitcherStatus, null>,
  { role: PaletteRole; pulse?: boolean }
> = {
  working: { role: "warning", pulse: true },
  unread: { role: "success" },
  error: { role: "danger" },
};

const STATUS_LABELS: Record<Exclude<SwitcherStatus, null>, string> = {
  working: "working",
  unread: "unread",
  error: "error",
};

function switcherStatus(sage: Sage): SwitcherStatus {
  const hasRunningSpecialist = sage.specialists.some(
    (run) => run.status === "running",
  );
  if (sage.running || hasRunningSpecialist) return "working";
  if (sage.error !== null) return "error";
  if (sage.unread) return "unread";
  return null;
}

const CONTENT_CLASS =
  "z-50 flex max-h-[min(22rem,70vh)] w-64 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

function SwitcherRow({
  item,
  icon,
  current,
  onSelect,
}: {
  item: Sage;
  icon: "sages/sage" | "GitBranch";
  current: boolean;
  onSelect: () => void;
}) {
  const status = switcherStatus(item);
  return (
    <button
      type="button"
      aria-current={current ? "page" : undefined}
      onClick={onSelect}
      className={`flex min-h-9 w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none ${current ? "bg-accent/60 font-medium" : ""}`}
    >
      <Icon name={icon} className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{item.name}</span>
      {status === null ? null : (
        <span
          aria-label={STATUS_LABELS[status]}
          className={`size-1.5 shrink-0 rounded-full ${STATUS_DOT_ROLES[status].pulse ? "animate-pulse" : ""}`}
          style={{
            backgroundColor: sageColor.solid(STATUS_DOT_ROLES[status].role),
          }}
        />
      )}
    </button>
  );
}

/**
 * Header title for a sage or acolyte chat. When the chat belongs to a family
 * (a lead with open acolytes, or an acolyte under a lead), tapping the title
 * opens a popover listing the lead sage at the top and its acolytes below.
 */
export function SageHeaderTitle({
  sage,
  lead,
  acolytes,
}: {
  sage: Sage;
  /** The family's lead sage (sage itself for a lead, parent for an acolyte). */
  lead: Sage | undefined;
  /** Open acolytes belonging to `lead` (plus `sage` itself if archived). */
  acolytes: Sage[];
}) {
  const navigate = useBbNavigate();
  const portalScopeProps = usePortalScopeProps();
  const paletteStyle = usePaletteStyle();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [sage.id]);

  if (sage.envoyId != null || lead === undefined || acolytes.length === 0) {
    return (
      <div className="min-w-0 shrink truncate text-sm font-medium">
        {sage.name}
      </div>
    );
  }

  const select = (targetId: string) => {
    setOpen(false);
    if (targetId !== sage.id) toSage(navigate, targetId);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="group -ml-1.5 flex min-w-0 max-w-full shrink items-center gap-1 rounded-md px-1.5 py-1 text-sm font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-accent-foreground"
        >
          <span className="min-w-0 truncate">{sage.name}</span>
          <Icon
            name="ChevronDown"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          {...portalScopeProps}
          data-sage-switcher=""
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={CONTENT_CLASS}
          style={paletteStyle}
        >
          <SwitcherRow
            item={lead}
            icon="sages/sage"
            current={lead.id === sage.id}
            onSelect={() => select(lead.id)}
          />
          <div className="my-1 border-t border-border" />
          <div className="flex flex-col gap-0.5">
            {acolytes.map((acolyte) => (
              <SwitcherRow
                key={acolyte.id}
                item={acolyte}
                icon="GitBranch"
                current={acolyte.id === sage.id}
                onSelect={() => select(acolyte.id)}
              />
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
