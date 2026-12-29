// The Sages section of bb's plugin settings: choices made with bb's own
// pickers, so they follow the providers, models and specialists set up in bb.
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
  useSdk,
  type ExperimentalProviderModelPickerValue as PickerValue,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";
import type { ListedSage, Preferences, rpcContract } from "./server";
import type { envoyRpcContract, Specialist } from "./envoy-contract";
import type { badgeRpcContract } from "./sidebar-section";
import { Button } from "@/components/ui/button";
import {
  DEFAULT_PALETTE_COLORS,
  HEX_COLOR_RE,
  PALETTE_PRESETS,
  PALETTE_ROLES,
  badgeToneStyle,
  paletteCssVars,
  resolvePalette,
  sageColor,
  type PaletteColors,
  type PaletteId,
  type PaletteRole,
} from "./palette";

const SELECT =
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** bb's default provider and model, to start the picker from. */
async function defaultChoice(
  sdk: ReturnType<typeof useSdk>,
): Promise<PickerValue | null> {
  const options = await sdk.providers.models();
  const model = options.models.find((each) => each.isDefault) ?? options.models[0];
  const providerId =
    model?.routeProviderId ??
    options.providers.find((each) => each.available)?.id;
  if (!model || !providerId) return null;
  return {
    providerId,
    model: model.model,
    reasoningLevel: model.defaultReasoningEffort,
  } as PickerValue;
}

function PaletteSwatches({ colors }: { colors: PaletteColors }) {
  return (
    <span className="flex items-center gap-1" aria-hidden="true">
      {PALETTE_ROLES.map(({ key }) => (
        <span
          key={key}
          className="size-3 rounded-full ring-1 ring-black/10 dark:ring-white/15"
          style={{ backgroundColor: colors[key] }}
        />
      ))}
    </span>
  );
}

function PalettePickerSection({
  paletteId,
  customPalette,
  onSelectPreset,
  onSaveCustom,
}: {
  paletteId: PaletteId;
  customPalette: PaletteColors;
  onSelectPreset: (id: PaletteId, seedCustom?: PaletteColors) => void;
  onSaveCustom: (next: PaletteColors) => void;
}) {
  const [draft, setDraft] = useState<Record<PaletteRole, string>>(customPalette);

  useEffect(() => {
    setDraft(customPalette);
  }, [customPalette]);

  const activeColors = resolvePalette(
    paletteId,
    paletteId === "custom" ? draft : customPalette,
  );
  const previewStyle = paletteCssVars(activeColors) as CSSProperties;

  const updateCustomRole = (role: PaletteRole, value: string) => {
    const nextDraft = { ...draft, [role]: value };
    setDraft(nextDraft);
    if (
      PALETTE_ROLES.every(({ key }) => HEX_COLOR_RE.test(nextDraft[key]))
    ) {
      onSaveCustom(nextDraft as PaletteColors);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-medium">Color palette</p>
        <p className="text-xs text-muted-foreground">
          Standardizes accents across briefings, system issue cards, status
          indicators, watcher pills, and the specialists popover. Matches the
          presets in Sidebar Thread Details.
        </p>
      </div>

      <div
        role="radiogroup"
        aria-label="Color palette"
        className="grid grid-cols-2 gap-2 sm:grid-cols-4"
      >
        {PALETTE_PRESETS.map((preset) => {
          const selected = paletteId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onSelectPreset(preset.id)}
              className={`flex flex-col items-start gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                selected
                  ? "border-foreground/50 bg-accent/60"
                  : "border-border hover:border-foreground/30 hover:bg-accent/30"
              }`}
            >
              <span className="text-xs font-medium text-foreground">
                {preset.label}
              </span>
              <PaletteSwatches colors={preset.colors} />
            </button>
          );
        })}
        <button
          type="button"
          role="radio"
          aria-checked={paletteId === "custom"}
          onClick={() =>
            onSelectPreset(
              "custom",
              paletteId === "custom" ? customPalette : activeColors,
            )
          }
          className={`flex flex-col items-start gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
            paletteId === "custom"
              ? "border-foreground/50 bg-accent/60"
              : "border-border hover:border-foreground/30 hover:bg-accent/30"
          }`}
        >
          <span className="text-xs font-medium text-foreground">Custom</span>
          <PaletteSwatches
            colors={
              paletteId === "custom"
                ? activeColors
                : customPalette
            }
          />
        </button>
      </div>

      <div
        className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
        style={previewStyle}
      >
        <span
          className="font-semibold"
          style={{ color: activeColors.primary }}
        >
          Section
        </span>
        <span className="text-muted-foreground">·</span>
        <span
          className="font-semibold"
          style={{ color: activeColors.secondary }}
        >
          specialist
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
          style={badgeToneStyle("success")}
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: sageColor.solid("success") }}
          />
          Ready
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
          style={badgeToneStyle("warning")}
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: sageColor.solid("warning") }}
          />
          Working
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
          style={badgeToneStyle("danger", "strong")}
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: sageColor.solid("danger") }}
          />
          Blocked
        </span>
        <span
          className="ml-auto font-medium"
          style={{ color: sageColor.text("info") }}
        >
          Open thread
        </span>
      </div>

      {paletteId === "custom" ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <div className="grid gap-2.5 sm:grid-cols-2">
            {PALETTE_ROLES.map(({ key, label, hint }) => {
              const value = draft[key];
              const valid = HEX_COLOR_RE.test(value);
              return (
                <label
                  key={key}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">
                      {label}
                    </span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {hint}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <input
                      aria-label={`${label} color picker`}
                      type="color"
                      value={valid ? value : DEFAULT_PALETTE_COLORS[key]}
                      onChange={(e) => updateCustomRole(key, e.target.value)}
                      className="h-7 w-9 cursor-pointer rounded border border-input bg-transparent p-0.5"
                    />
                    <input
                      aria-label={`${label} hex`}
                      aria-invalid={!valid}
                      maxLength={7}
                      value={value}
                      onChange={(e) => updateCustomRole(key, e.target.value)}
                      className="h-7 w-[5.5rem] rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground outline-none focus:border-ring aria-[invalid=true]:border-destructive"
                    />
                  </span>
                </label>
              );
            })}
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              className="h-7 text-xs"
              onClick={() => onSaveCustom(DEFAULT_PALETTE_COLORS)}
            >
              Reset custom colors
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SagesSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const envoyRpc = useRpc<typeof envoyRpcContract>();
  const badgeRpc = useRpc<typeof badgeRpcContract>();
  const sdk = useSdk();
  const [badgeSources, setBadgeSources] = useState<
    { id: string; label: string }[] | null
  >(null);
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [fallback, setFallback] = useState<PickerValue | null>(null);
  const [specialists, setSpecialists] = useState<Specialist[] | null>(null);
  const [sages, setSages] = useState<ListedSage[] | null>(null);
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  useEffect(() => {
    rpc.call("sages_preferences").then(setPreferences, report);
    rpc.call("sages_list", null).then((result) => setSages(result.sages), report);
    rpc
      .call("sages_projects", null)
      .then((result) => setProjects(result.projects), report);
    envoyRpc
      .call("envoys_specialists")
      .then((result) => setSpecialists(result.specialists), report);
    badgeRpc
      .call("envoys_badge_sources")
      .then((result) => setBadgeSources(result.sources), report);
    defaultChoice(sdk).then(setFallback, () => {});
  }, [rpc, envoyRpc, badgeRpc, sdk, report]);

  const save = (patch: Partial<Preferences>) =>
    rpc.call("sages_set_preferences", patch).then((next) => {
      setPreferences(next);
      setError(null);
    }, report);

  if (preferences === null)
    return <p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p>;
  const summaryModel = (preferences.summaryModel as PickerValue | null) ?? fallback;
  const watcherModel =
    (preferences.watcherModel as PickerValue | null) ?? summaryModel;
  const envoyModel = (preferences.envoyModel as PickerValue | null) ?? fallback;
  const laneModel = (preferences.laneModel as PickerValue | null) ?? fallback;
  const handoff = preferences.readyHandoffSpecialist;
  const inbox = preferences.feedbackTargetSageId;
  // Open sages and acolytes; an acolyte names its lead.
  const inboxes = (sages ?? [])
    .filter((each) => each.envoyId === null && each.archivedAt === null)
    .map((each) => {
      const lead = sages?.find((other) => other.id === each.parentId);
      return {
        id: each.id,
        label: each.parentId === null ? each.name : `${lead?.name ?? "?"} › ${each.name} (acolyte)`,
      };
    });
  return (
    <div className="flex flex-col gap-5">
      <PalettePickerSection
        paletteId={preferences.colorPalette}
        customPalette={preferences.customPalette}
        onSelectPreset={(id, seedCustom) =>
          void save(
            seedCustom
              ? { colorPalette: id, customPalette: seedCustom }
              : { colorPalette: id },
          )
        }
        onSaveCustom={(next) =>
          void save({ colorPalette: "custom", customPalette: next })
        }
      />
      <div className="space-y-2">
        <p className="text-sm font-medium">Summary model</p>
        <p className="text-xs text-muted-foreground">
          Writes each sage's memory and an acolyte's closing summary. A cheap,
          fast model is enough.{" "}
          {preferences.summaryModel === null
            ? "Using each sage's own model until you pick one."
            : ""}
        </p>
        <div className="flex items-center gap-2">
          {summaryModel ? (
            <ProviderModelPicker
              value={summaryModel}
              onChange={(value) => void save({ summaryModel: value })}
            />
          ) : (
            <span className="text-sm text-muted-foreground">Each sage's model</span>
          )}
          {preferences.summaryModel !== null ? (
            <Button
              variant="ghost"
              className="h-8 text-xs"
              onClick={() => void save({ summaryModel: null })}
            >
              Use each sage's model
            </Button>
          ) : null}
        </div>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">Watcher model</p>
        <p className="text-xs text-muted-foreground">
          Evaluates watched sages and their specialists to catch off-the-rails
          work and alert the project's Systems Auditor. A cheap, fast model is
          enough.{" "}
          {preferences.watcherModel === null
            ? "Using the summary model until you pick one."
            : ""}
        </p>
        <div className="flex items-center gap-2">
          {watcherModel ? (
            <ProviderModelPicker
              value={watcherModel}
              onChange={(value) => void save({ watcherModel: value })}
            />
          ) : (
            <span className="text-sm text-muted-foreground">Summary model</span>
          )}
          {preferences.watcherModel !== null ? (
            <Button
              variant="ghost"
              className="h-8 text-xs"
              onClick={() => void save({ watcherModel: null })}
            >
              Use summary model
            </Button>
          ) : null}
        </div>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">Envoy model</p>
        <p className="text-xs text-muted-foreground">
          Runs each new Envoy's chat unless the composer picks a model.{" "}
          {preferences.envoyModel === null
            ? "Using bb's default model until you pick one."
            : ""}
        </p>
        <div className="flex items-center gap-2">
          {envoyModel ? (
            <ProviderModelPicker
              value={envoyModel}
              onChange={(value) => void save({ envoyModel: value })}
            />
          ) : (
            <span className="text-sm text-muted-foreground">bb's default model</span>
          )}
          {preferences.envoyModel !== null ? (
            <Button
              variant="ghost"
              className="h-8 text-xs"
              onClick={() => void save({ envoyModel: null })}
            >
              Use bb's default
            </Button>
          ) : null}
        </div>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">Envoy lane model</p>
        <p className="text-xs text-muted-foreground">
          Runs the lanes, which write the code.{" "}
          {preferences.laneModel === null
            ? "Using each Envoy's own model until you pick one."
            : ""}
        </p>
        <div className="flex items-center gap-2">
          {laneModel ? (
            <ProviderModelPicker
              value={laneModel}
              onChange={(value) => void save({ laneModel: value })}
            />
          ) : (
            <span className="text-sm text-muted-foreground">Each Envoy's model</span>
          )}
          {preferences.laneModel !== null ? (
            <Button
              variant="ghost"
              className="h-8 text-xs"
              onClick={() => void save({ laneModel: null })}
            >
              Use each Envoy's model
            </Button>
          ) : null}
        </div>
      </div>
      <label className="space-y-2 text-sm">
        <span className="font-medium">Ready-PR handoff specialist</span>
        <p className="text-xs text-muted-foreground">
          An Envoy hands its PR to this specialist once the PR is marked ready
          for review; a watcher automation it owns tells it when. With none,
          attached PRs get no watcher.
        </p>
        <select
          className={SELECT}
          value={handoff}
          onChange={(e) => void save({ readyHandoffSpecialist: e.target.value })}
        >
          <option value="">None</option>
          {(specialists ?? []).map((each) => (
            <option key={each.name} value={each.name}>
              {each.name}
            </option>
          ))}
          {handoff && !specialists?.some((each) => each.name === handoff) ? (
            <option value={handoff}>{handoff} (unavailable)</option>
          ) : null}
        </select>
      </label>
      <label className="space-y-2 text-sm">
        <span className="font-medium">Feedback inbox</span>
        <p className="text-xs text-muted-foreground">
          With a sage or acolyte chosen, Envoys, their lanes and specialist
          threads get a report_feedback tool that silently logs friction with
          the dev setup and tooling into its chat, without starting a turn.
          With none, the tool is off.
        </p>
        <select
          className={SELECT}
          value={inbox ?? ""}
          onChange={(e) => void save({ feedbackTargetSageId: e.target.value || null })}
        >
          <option value="">None (tool disabled)</option>
          {inboxes.map((each) => (
            <option key={each.id} value={each.id}>
              {each.label}
            </option>
          ))}
          {inbox && !inboxes.some((each) => each.id === inbox) ? (
            <option value={inbox}>{inbox} (unavailable)</option>
          ) : null}
        </select>
      </label>
      <div className="space-y-2 text-sm">
        <p className="font-medium">Project system auditors</p>
        <p className="text-xs text-muted-foreground">
          For each project with a chosen sage or acolyte, every thread in that
          project (except the auditor itself) gets a{" "}
          <code className="font-mono">report_system_issue</code> tool that
          actively delivers system, pipeline, and architecture reports to it.
        </p>
        <div className="space-y-2">
          {(projects ?? []).map((project) => {
            const current =
              preferences.systemIssueTargetsByProject[project.id] ?? "";
            return (
              <label
                key={project.id}
                className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                <span className="truncate text-xs font-medium">
                  {project.name}
                </span>
                <select
                  className={`${SELECT} sm:max-w-xs`}
                  value={current}
                  onChange={(e) => {
                    const next = { ...preferences.systemIssueTargetsByProject };
                    if (e.target.value) next[project.id] = e.target.value;
                    else delete next[project.id];
                    void save({ systemIssueTargetsByProject: next });
                  }}
                >
                  <option value="">None (tool disabled)</option>
                  {inboxes.map((each) => (
                    <option key={each.id} value={each.id}>
                      {each.label}
                    </option>
                  ))}
                  {current && !inboxes.some((each) => each.id === current) ? (
                    <option value={current}>{current} (unavailable)</option>
                  ) : null}
                </select>
              </label>
            );
          })}
        </div>
      </div>
      <div className="space-y-2 text-sm">
        <p className="font-medium">Envoy badges</p>
        <p className="text-xs text-muted-foreground">
          Shown on Envoy rows in the Sidebar Thread Details sidebar. Other
          plugins add sources by publishing envoy-decorations.v1.get.
        </p>
        {(badgeSources ?? []).map((source) => {
          const hidden = preferences.hiddenEnvoyBadges.includes(source.id);
          return (
            <label className="flex items-center gap-2" key={source.id}>
              <input
                checked={!hidden}
                onChange={() =>
                  void save({
                    hiddenEnvoyBadges: hidden
                      ? preferences.hiddenEnvoyBadges.filter(
                          (id) => id !== source.id,
                        )
                      : [...preferences.hiddenEnvoyBadges, source.id],
                  })
                }
                type="checkbox"
              />
              <span>{source.label}</span>
            </label>
          );
        })}
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export function registerSettingsApp(app: PluginAppBuilder) {
  app.slots.settingsSection({
    id: "choices",
    title: "Models and handoff",
    description: "Picked from the providers and specialists set up in bb.",
    component: SagesSettings,
  });
}
