// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck -- A2UI's declaration graph is too large for this app's TypeScript budget.
"use client";

import { useEffect, useState, type ComponentType } from "react";
import { A2uiSurface as RawA2uiSurface } from "@a2ui/react";
import { Catalog, MessageProcessor, type ComponentApi } from "@a2ui/web_core";
import { basicCatalog, injectBasicCatalogStyles, setMarkdownRenderer } from "@a2ui/web_core/catalogs/basic/v1";
import { assistantCatalog } from "./catalog";
import type { AssistantAction, AssistantProcessor, AssistantSurface } from "./types";
export type { AssistantAction } from "./types";

const A2uiSurface = RawA2uiSurface as unknown as ComponentType<{ surface: unknown }>;

export function createAssistantProcessor(onAction: (action: AssistantAction) => void): AssistantProcessor {
  const catalogs = [basicCatalog, assistantCatalog] as unknown as Catalog<ComponentApi>[];
  return new MessageProcessor(
    catalogs,
    (action) => onAction(action),
    { reportErrorsOnly: true, errorHandler: (error) => console.warn("[assistant-a2ui]", error.error.message) },
  ) as unknown as AssistantProcessor;
}

export function A2uiRenderer({ processor }: { processor: AssistantProcessor }) {
  const [surfaces, setSurfaces] = useState<AssistantSurface[]>(() => Array.from(processor.model.surfacesMap.values()));

  useEffect(() => {
    injectBasicCatalogStyles();
    void import("@a2ui/markdown-it")
      .then(({ renderMarkdown }) => setMarkdownRenderer(renderMarkdown))
      .catch(() => undefined);
    const sync = () => setSurfaces(Array.from(processor.model.surfacesMap.values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    sync();
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [processor]);

  if (surfaces.length === 0) return null;
  return (
    <div className="a2ui-stage">
      {surfaces.map((surface) => <A2uiSurface key={surface.id} surface={surface} />)}
    </div>
  );
}
