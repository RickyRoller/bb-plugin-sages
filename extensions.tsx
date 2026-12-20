// Generic frontend extension point for plugins that want to contribute
// actions to the Sages header bar and open an associated side-panel view
// without Sages knowing about those plugins.
import { useEffect, useState } from "react";
import {
  experimental_useAppPanel,
  experimental_useTabVisible,
  type JsonValue,
  type PluginAppBuilder,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";

export const SAGES_EXTENSIONS_KEY = Symbol.for("bb.sages.extensions.v1");

const SAGES_PANEL_ID = "sages";
const EXTENSION_TAB_ID = "extension-panel";

const EXTENSION_TAB = {
  id: EXTENSION_TAB_ID,
  context: { kind: "nav-panel", panelId: SAGES_PANEL_ID },
  availability: "action",
} as const;

export type SagesExtensionParams = Record<
  string,
  string | number | boolean | null
>;

export interface SagesHeaderPanelRequest {
  /** Stable identifier of the extension owning the panel. */
  id: string;
  /** Tab title shown in BB's side panel. */
  title: string;
  /** Optional JSON-serializable parameters for the panel instance. */
  params?: SagesExtensionParams;
}

export interface SagesHeaderSlotSnapshot {
  sageId: string;
  sageName: string;
  projectId: string | null;
  isAcolyte: boolean;
  isEnvoy: boolean;
  /** DOM element in the sage header bar for portaling action controls. */
  headerElement: HTMLElement;
  togglePanel: (request: SagesHeaderPanelRequest) => boolean;
  openPanel: (request: SagesHeaderPanelRequest) => boolean;
  closePanel: () => void;
}

export interface SagesPanelSlotSnapshot {
  id: string;
  params: SagesExtensionParams | null;
  /** DOM element inside the open Sages side panel tab for portaling UI. */
  panelElement: HTMLElement;
  visible: boolean;
}

export interface SagesExtensionsStore {
  header: SagesHeaderSlotSnapshot | null;
  panels: Map<string, SagesPanelSlotSnapshot>;
  listeners: Set<() => void>;
  getHeader(): SagesHeaderSlotSnapshot | null;
  getPanel(id: string): SagesPanelSlotSnapshot | null;
  subscribe(listener: () => void): () => void;
}

function getOrCreateStore(): SagesExtensionsStore {
  const root = globalThis as Record<PropertyKey, unknown>;
  const existing = root[SAGES_EXTENSIONS_KEY] as
    | SagesExtensionsStore
    | undefined;
  if (existing !== undefined) {
    return existing;
  }
  const store: SagesExtensionsStore = {
    header: null,
    panels: new Map(),
    listeners: new Set(),
    getHeader() {
      return store.header;
    },
    getPanel(id: string) {
      return store.panels.get(id) ?? null;
    },
    subscribe(listener: () => void) {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
  };
  root[SAGES_EXTENSIONS_KEY] = store;
  return store;
}

function notify(store: SagesExtensionsStore): void {
  for (const listener of [...store.listeners]) {
    try {
      listener();
    } catch {
      // Isolate extension listeners from Sages rendering.
    }
  }
}

const extensionParamsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

const tabParamsSchema = z.object({
  id: z.string().min(1),
  params: extensionParamsSchema.nullable().optional(),
});

function toTabParams(request: SagesHeaderPanelRequest): JsonValue {
  return {
    id: request.id,
    params: request.params ?? null,
  };
}

/**
 * Renders an inline portal anchor inside a sage's header bar and publishes
 * the active sage context to `globalThis[Symbol.for("bb.sages.extensions.v1")]`.
 */
export function SageHeaderExtensionSlot({
  sageId,
  sageName,
  projectId,
  isAcolyte,
  isEnvoy,
}: {
  sageId: string;
  sageName: string;
  projectId: string | null;
  isAcolyte: boolean;
  isEnvoy: boolean;
}) {
  const panel = experimental_useAppPanel();
  const [headerElement, setHeaderElement] = useState<HTMLDivElement | null>(
    null,
  );

  useEffect(() => {
    if (headerElement === null) {
      return;
    }
    const store = getOrCreateStore();
    const snapshot: SagesHeaderSlotSnapshot = {
      sageId,
      sageName,
      projectId,
      isAcolyte,
      isEnvoy,
      headerElement,
      togglePanel: (request) =>
        panel.toggleTab({
          tab: EXTENSION_TAB,
          params: toTabParams(request),
          title: request.title,
        }),
      openPanel: (request) =>
        panel.openTab({
          tab: EXTENSION_TAB,
          params: toTabParams(request),
          title: request.title,
        }),
      closePanel: () => panel.close(),
    };
    store.header = snapshot;
    notify(store);
    return () => {
      if (store.header === snapshot) {
        store.header = null;
        notify(store);
      }
    };
  }, [headerElement, sageId, sageName, projectId, isAcolyte, isEnvoy, panel]);

  return (
    <div
      ref={setHeaderElement}
      data-sages-header-actions=""
      className="contents"
    />
  );
}

function ExtensionPanelTab({
  params,
}: PluginNavPanelProps & { params: JsonValue | null }) {
  const visible = experimental_useTabVisible();
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null);
  const parsed = tabParamsSchema.safeParse(params);
  const id = parsed.success ? parsed.data.id : null;
  const serializedParams = parsed.success
    ? JSON.stringify(parsed.data.params ?? null)
    : null;

  useEffect(() => {
    if (panelElement === null || id === null) {
      return;
    }
    const store = getOrCreateStore();
    const extensionParams =
      serializedParams === null
        ? null
        : (JSON.parse(serializedParams) as SagesExtensionParams | null);
    const snapshot: SagesPanelSlotSnapshot = {
      id,
      params: extensionParams,
      panelElement,
      visible,
    };
    store.panels.set(id, snapshot);
    notify(store);
    return () => {
      if (store.panels.get(id) === snapshot) {
        store.panels.delete(id);
        notify(store);
      }
    };
  }, [panelElement, id, serializedParams, visible]);

  return <div ref={setPanelElement} data-sages-extension-panel={id ?? ""} />;
}

export function registerExtensionSlots(app: PluginAppBuilder): void {
  app.slots.experimental_tab({
    id: EXTENSION_TAB_ID,
    title: "Extension",
    icon: "sages/sage",
    context: { kind: "nav-panel", panelId: SAGES_PANEL_ID },
    availability: "action",
    component: ExtensionPanelTab,
  });
}
