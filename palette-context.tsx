import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import {
  DEFAULT_PALETTE_COLORS,
  paletteCssVars,
  resolvePalette,
  type PaletteColors,
} from "./palette";

const PaletteContext = createContext<PaletteColors>(DEFAULT_PALETTE_COLORS);

export function usePalette(): PaletteColors {
  return useContext(PaletteContext);
}

export function usePaletteStyle(): CSSProperties {
  return paletteCssVars(usePalette()) as CSSProperties;
}

/**
 * Loads the active Sages palette from preferences and updates live when
 * preferences change in Settings.
 */
export function SagePaletteProvider({
  children,
  initialColors,
}: {
  children: ReactNode;
  initialColors?: PaletteColors;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [colors, setColors] = useState<PaletteColors>(
    initialColors ?? DEFAULT_PALETTE_COLORS,
  );

  const load = useCallback(() => {
    Promise.resolve()
      .then(() => rpc.call("sages_preferences", null))
      .then((prefs) => {
        if (!prefs) return;
        setColors(resolvePalette(prefs.colorPalette, prefs.customPalette));
      })
      .catch(() => {});
  }, [rpc]);

  useEffect(() => {
    if (initialColors) return;
    load();
  }, [initialColors, load]);

  useRealtime("preferences-changed", load);

  return (
    <PaletteContext.Provider value={colors}>
      {children}
    </PaletteContext.Provider>
  );
}
