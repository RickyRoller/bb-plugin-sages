// --- Sage / Acolyte trajectory watcher popover & header pill ---
// Lets the user arm/disarm the opt-in watcher, set optional guardrails, and
// choose between auto-disarm (default) and persistent watching across turns.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import type { ListedSage, rpcContract } from "./server";
import { sageColor } from "./palette";
import { usePaletteStyle } from "./palette-context";

const CONTENT_CLASS =
  "z-50 flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-3 rounded-md border border-border bg-popover p-3.5 text-sm text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

export function SageWatchPopover({
  sage,
  open,
  onOpenChange,
}: {
  sage: ListedSage;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const portalScopeProps = usePortalScopeProps();
  const paletteStyle = usePaletteStyle();
  const watch = sage.watch?.active ? sage.watch : null;

  const [notes, setNotes] = useState(watch?.notes ?? "");
  const [persistent, setPersistent] = useState(watch?.persistent ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setNotes(watch?.notes ?? "");
    setPersistent(watch?.persistent ?? false);
    setError(null);
  }, [sage.id, watch?.notes, watch?.persistent, open]);

  const dirty =
    watch !== null &&
    (notes.trim() !== watch.notes.trim() || persistent !== watch.persistent);

  const save = async (active: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await rpc.call("sages_watch", {
        id: sage.id,
        active,
        persistent,
        notes: notes.trim(),
      });
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const watchTitle = watch
    ? `Watching (${watch.persistent ? "persistent" : "auto-disarm"})${
        watch.flagsCount > 0
          ? ` · ${watch.flagsCount} ${watch.flagsCount === 1 ? "flag" : "flags"}`
          : ""
      }`
    : undefined;

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Anchor asChild>
        <div className="flex h-7 shrink-0 items-center" title={watchTitle}>
          {watch ? (
            <Popover.Trigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="relative hidden size-7 shrink-0 text-muted-foreground hover:text-foreground sm:inline-flex"
                aria-label={watchTitle}
                data-sage-watch-pill=""
              >
                <Icon name="Eye" className="size-3.5" />
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 size-1.5 rounded-full"
                  style={{
                    backgroundColor: sageColor.solid(
                      watch.flagsCount > 0 ? "warning" : "success",
                    ),
                  }}
                />
              </Button>
            </Popover.Trigger>
          ) : null}
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          {...portalScopeProps}
          data-sage-watch-popover=""
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className={CONTENT_CLASS}
          style={paletteStyle}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <Icon name="Eye" className="size-3.5 text-muted-foreground" />
                <span>Trajectory watcher</span>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Watches this {sage.parentId === null ? "sage" : "acolyte"} and
                any specialists it spawns, flagging off-the-rails work to the
                project's Systems Auditor.
              </p>
            </div>
          </div>

          {watch ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: sageColor.text("success") }}
              >
                <span
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: sageColor.solid("success") }}
                />
                Active ({watch.persistent ? "persistent" : "auto-disarm"})
              </span>
              {watch.armedBy === "sage" ? <span>· armed by agent</span> : null}
              {(watch.scope ?? (watch.armedBy === "sage" ? "specialists" : "all")) ===
              "specialists" ? (
                <span>· specialists only</span>
              ) : null}
              {watch.flagsCount > 0 ? (
                <span>
                  · {watch.flagsCount}{" "}
                  {watch.flagsCount === 1 ? "flag" : "flags"}
                </span>
              ) : null}
            </div>
          ) : null}

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-foreground">
              Guardrails (optional)
            </span>
            <textarea
              rows={3}
              maxLength={2000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Fix the root cause; flag if a specialist starts building a custom workaround or rewriting unrelated systems."
              className="w-full resize-none rounded-md border border-input bg-transparent px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </label>

          <label className="flex items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={persistent}
              onChange={(e) => setPersistent(e.target.checked)}
              className="size-3.5 rounded border-input"
            />
            <span>Keep armed across turns (don't auto-disarm)</span>
          </label>

          {error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-0.5">
            {watch ? (
              <>
                <Button
                  variant="ghost"
                  className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                  disabled={saving}
                  onClick={() => void save(false)}
                >
                  Stop watching
                </Button>
                {dirty ? (
                  <Button
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    onClick={() => void save(true)}
                  >
                    Save
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                className="h-7 px-2.5 text-xs"
                disabled={saving}
                onClick={() => void save(true)}
              >
                Start watching
              </Button>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
