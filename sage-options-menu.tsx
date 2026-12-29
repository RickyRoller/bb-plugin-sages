// --- Sage / Acolyte header options menu ---
// Collapses New acolyte / Close acolyte, Edit, and Delete into a single
// header overflow button to keep the header uncluttered on mobile and desktop.
import { useEffect, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { pillToneStyle, sageColor } from "./palette";
import { usePaletteStyle } from "./palette-context";

const CONTENT_CLASS =
  "z-50 flex w-48 max-w-[calc(100vw-1rem)] flex-col rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

function OptionItem({
  icon,
  label,
  trailing,
  destructive = false,
  onSelect,
}: {
  icon: "GitBranch" | "Archive" | "Edit" | "Trash2" | "Eye";
  label: string;
  trailing?: ReactNode;
  destructive?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className={`flex min-h-9 w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors focus-visible:outline-none ${
        destructive
          ? "text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10"
          : "text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
      }`}
    >
      <Icon
        name={icon}
        className={`size-3.5 shrink-0 ${destructive ? "text-destructive" : "text-muted-foreground"}`}
      />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </button>
  );
}

export function SageOptionsMenu({
  sageId,
  isAcolyte,
  canClose,
  watching = false,
  watchFlagsCount = 0,
  onWatch,
  onNewAcolyte,
  onCloseAcolyte,
  onEdit,
  onDelete,
}: {
  sageId: string;
  isAcolyte: boolean;
  canClose: boolean;
  watching?: boolean;
  watchFlagsCount?: number;
  onWatch?: () => void;
  onNewAcolyte: () => void;
  onCloseAcolyte: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const portalScopeProps = usePortalScopeProps();
  const paletteStyle = usePaletteStyle();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [sageId]);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative size-7 shrink-0"
          aria-label={isAcolyte ? "Acolyte options" : "Sage options"}
        >
          <Icon name="MoreHorizontal" className="size-4" />
          {watching ? (
            <span
              aria-hidden="true"
              data-sage-options-watch-dot=""
              className="absolute right-1 top-1 size-1.5 rounded-full sm:hidden"
              style={{
                backgroundColor: sageColor.solid(
                  watchFlagsCount > 0 ? "warning" : "success",
                ),
              }}
            />
          ) : null}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          {...portalScopeProps}
          data-sage-options-menu=""
          role="menu"
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className={CONTENT_CLASS}
          style={paletteStyle}
        >
          {onWatch ? (
            <OptionItem
              icon="Eye"
              label={watching ? "Watching" : "Watch"}
              trailing={
                watching ? (
                  <span className="flex shrink-0 items-center gap-1.5">
                    {watchFlagsCount > 0 ? (
                      <span
                        className="rounded px-1 text-[10px] font-medium"
                        style={pillToneStyle("warning")}
                      >
                        {watchFlagsCount}
                      </span>
                    ) : null}
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: sageColor.solid("success") }}
                    />
                  </span>
                ) : null
              }
              onSelect={() => choose(onWatch)}
            />
          ) : null}
          {isAcolyte && canClose ? (
            <OptionItem
              icon="Archive"
              label="Close acolyte"
              onSelect={() => choose(onCloseAcolyte)}
            />
          ) : null}
          {isAcolyte ? null : (
            <OptionItem
              icon="GitBranch"
              label="New acolyte"
              onSelect={() => choose(onNewAcolyte)}
            />
          )}
          <OptionItem
            icon="Edit"
            label="Edit"
            onSelect={() => choose(onEdit)}
          />
          <div className="my-1 border-t border-border" />
          <OptionItem
            icon="Trash2"
            label="Delete"
            destructive
            onSelect={() => choose(onDelete)}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
