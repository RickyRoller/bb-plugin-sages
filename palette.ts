// Standardized semantic color palettes for Sages UI.
// Surfaces, borders, and base text remain owned by BB's light/dark theme;
// palettes define the six semantic accent roles used across cards, status
// indicators, badges, and popovers.
import { z } from "zod";

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const hexColorSchema = z.string().regex(HEX_COLOR_RE);

export const paletteColorsSchema = z.object({
  /** Primary accent: project/chat headers, pipeline issues. */
  primary: hexColorSchema,
  /** Secondary accent: specialist names, architecture issues. */
  secondary: hexColorSchema,
  /** Positive status: ready, done, active, watching, passing checks. */
  success: hexColorSchema,
  /** Active/caution status: working, blocked, needs input, parked, inefficiency. */
  warning: hexColorSchema,
  /** Error/alert status: failed, error, friction, cancelled. */
  danger: hexColorSchema,
  /** Informational/action accent: links, tooling, completed. */
  info: hexColorSchema,
});

export type PaletteColors = z.infer<typeof paletteColorsSchema>;
export type PaletteRole = keyof PaletteColors;

export interface PalettePreset {
  id: PresetPaletteId;
  label: string;
  colors: PaletteColors;
}

export const PRESET_PALETTE_IDS = [
  "default",
  "catppuccin",
  "tokyo-night",
  "nord",
  "rose-pine",
  "gruvbox",
  "solarized",
] as const;

export type PresetPaletteId = (typeof PRESET_PALETTE_IDS)[number];

export const paletteIdSchema = z.enum([...PRESET_PALETTE_IDS, "custom"]);
export type PaletteId = z.infer<typeof paletteIdSchema>;

export const PALETTE_PRESETS: readonly PalettePreset[] = [
  {
    id: "default",
    label: "Default",
    colors: {
      primary: "#349383",
      secondary: "#7783df",
      success: "#10b981",
      warning: "#f59e0b",
      danger: "#f43f5e",
      info: "#3b82f6",
    },
  },
  {
    id: "catppuccin",
    label: "Catppuccin",
    colors: {
      primary: "#94e2d5",
      secondary: "#cba6f7",
      success: "#a6e3a1",
      warning: "#f9e2af",
      danger: "#f38ba8",
      info: "#89b4fa",
    },
  },
  {
    id: "tokyo-night",
    label: "Tokyo Night",
    colors: {
      primary: "#2ac3de",
      secondary: "#bb9af7",
      success: "#9ece6a",
      warning: "#e0af68",
      danger: "#f7768e",
      info: "#7aa2f7",
    },
  },
  {
    id: "nord",
    label: "Nord",
    colors: {
      primary: "#88c0d0",
      secondary: "#b48ead",
      success: "#a3be8c",
      warning: "#ebcb8b",
      danger: "#bf616a",
      info: "#81a1c1",
    },
  },
  {
    id: "rose-pine",
    label: "Rosé Pine",
    colors: {
      primary: "#9ccfd8",
      secondary: "#c4a7e7",
      success: "#31748f",
      warning: "#f6c177",
      danger: "#eb6f92",
      info: "#56949f",
    },
  },
  {
    id: "gruvbox",
    label: "Gruvbox",
    colors: {
      primary: "#689d6a",
      secondary: "#b16286",
      success: "#98971a",
      warning: "#d79921",
      danger: "#cc241d",
      info: "#458588",
    },
  },
  {
    id: "solarized",
    label: "Solarized",
    colors: {
      primary: "#2aa198",
      secondary: "#6c71c4",
      success: "#859900",
      warning: "#b58900",
      danger: "#dc322f",
      info: "#268bd2",
    },
  },
] as const;

export const DEFAULT_PALETTE_COLORS: PaletteColors = PALETTE_PRESETS[0].colors;

export const PALETTE_ROLES: readonly {
  key: PaletteRole;
  label: string;
  hint: string;
}[] = [
  { key: "primary", label: "Primary", hint: "Section headers, pipeline" },
  { key: "secondary", label: "Secondary", hint: "Specialists, architecture" },
  { key: "success", label: "Success", hint: "Ready, done, active, watching" },
  { key: "warning", label: "Warning", hint: "Working, blocked, needs input" },
  { key: "danger", label: "Danger", hint: "Failed, errors, friction" },
  { key: "info", label: "Info", hint: "Links, tooling, completed" },
];

export function resolvePalette(
  paletteId: PaletteId | undefined,
  customColors?: Partial<PaletteColors> | null,
): PaletteColors {
  if (paletteId === "custom" && customColors) {
    return {
      primary: HEX_COLOR_RE.test(customColors.primary ?? "")
        ? customColors.primary!
        : DEFAULT_PALETTE_COLORS.primary,
      secondary: HEX_COLOR_RE.test(customColors.secondary ?? "")
        ? customColors.secondary!
        : DEFAULT_PALETTE_COLORS.secondary,
      success: HEX_COLOR_RE.test(customColors.success ?? "")
        ? customColors.success!
        : DEFAULT_PALETTE_COLORS.success,
      warning: HEX_COLOR_RE.test(customColors.warning ?? "")
        ? customColors.warning!
        : DEFAULT_PALETTE_COLORS.warning,
      danger: HEX_COLOR_RE.test(customColors.danger ?? "")
        ? customColors.danger!
        : DEFAULT_PALETTE_COLORS.danger,
      info: HEX_COLOR_RE.test(customColors.info ?? "")
        ? customColors.info!
        : DEFAULT_PALETTE_COLORS.info,
    };
  }
  const preset = PALETTE_PRESETS.find((each) => each.id === paletteId);
  return preset ? preset.colors : DEFAULT_PALETTE_COLORS;
}

/** CSS custom properties injected on Sages roots and Radix portal contents. */
export function paletteCssVars(colors: PaletteColors): Record<string, string> {
  return {
    "--sage-primary": colors.primary,
    "--sage-secondary": colors.secondary,
    "--sage-success": colors.success,
    "--sage-warning": colors.warning,
    "--sage-danger": colors.danger,
    "--sage-info": colors.info,
  };
}

/** Semantic CSS helpers that preserve contrast across light and dark themes. */
export const sageColor = {
  solid: (role: PaletteRole) =>
    `var(--sage-${role}, ${DEFAULT_PALETTE_COLORS[role]})`,
  text: (role: PaletteRole) =>
    `color-mix(in srgb, var(--sage-${role}, ${DEFAULT_PALETTE_COLORS[role]}) 76%, var(--foreground))`,
  softBg: (role: PaletteRole, pct = 12) =>
    `color-mix(in srgb, var(--sage-${role}, ${DEFAULT_PALETTE_COLORS[role]}) ${pct}%, transparent)`,
  softBorder: (role: PaletteRole, pct = 34) =>
    `color-mix(in srgb, var(--sage-${role}, ${DEFAULT_PALETTE_COLORS[role]}) ${pct}%, transparent)`,
};

export function badgeToneStyle(
  role: PaletteRole,
  strength: "normal" | "strong" = "normal",
): Record<string, string> {
  return {
    color: sageColor.text(role),
    backgroundColor: sageColor.softBg(role, strength === "strong" ? 16 : 11),
    borderColor: sageColor.softBorder(role, strength === "strong" ? 42 : 32),
  };
}

export function pillToneStyle(role: PaletteRole): Record<string, string> {
  return {
    color: sageColor.text(role),
    backgroundColor: sageColor.softBg(role, 14),
  };
}
