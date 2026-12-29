import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PALETTE_COLORS,
  HEX_COLOR_RE,
  PALETTE_PRESETS,
  PALETTE_ROLES,
  badgeToneStyle,
  paletteCssVars,
  paletteIdSchema,
  resolvePalette,
} from "./palette.ts";

test("all curated presets have valid 6-digit hex colors for every semantic role", () => {
  assert.ok(PALETTE_PRESETS.length >= 7);
  for (const preset of PALETTE_PRESETS) {
    assert.equal(paletteIdSchema.parse(preset.id), preset.id);
    for (const { key } of PALETTE_ROLES) {
      assert.match(preset.colors[key], HEX_COLOR_RE);
    }
  }
});

test("resolvePalette returns preset colors, custom overrides, and safe defaults", () => {
  const nord = resolvePalette("nord");
  assert.equal(nord.primary, "#88c0d0");
  assert.equal(nord.secondary, "#b48ead");

  const custom = resolvePalette("custom", {
    primary: "#112233",
    secondary: "not-a-hex",
  });
  assert.equal(custom.primary, "#112233");
  assert.equal(custom.secondary, DEFAULT_PALETTE_COLORS.secondary);
  assert.equal(custom.success, DEFAULT_PALETTE_COLORS.success);

  assert.deepEqual(resolvePalette(undefined), DEFAULT_PALETTE_COLORS);
});

test("paletteCssVars and badgeToneStyle expose CSS custom properties", () => {
  const vars = paletteCssVars(resolvePalette("tokyo-night"));
  assert.equal(vars["--sage-primary"], "#2ac3de");
  assert.equal(vars["--sage-warning"], "#e0af68");
  const badge = badgeToneStyle("success");
  assert.match(badge.color, /--sage-success/);
  assert.match(badge.backgroundColor, /--sage-success/);
  assert.match(badge.borderColor, /--sage-success/);
});
