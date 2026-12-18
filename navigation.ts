import type { useBbNavigate } from "@get-bb/plugin-sdk/app";

export const PANEL_PATH = "sages";

/** Opens a sage's (or an acolyte's) chat. */
export function toSage(navigate: ReturnType<typeof useBbNavigate>, id: string) {
  navigate.toPluginPanel(PANEL_PATH, { subPath: id });
}
