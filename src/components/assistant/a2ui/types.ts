export interface AssistantAction {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: Record<string, unknown>;
}

export interface AssistantSurface {
  id: string;
}

export interface AssistantSubscription {
  unsubscribe: () => void;
}

export interface AssistantProcessor {
  model: {
    surfacesMap: Map<string, AssistantSurface>;
  };
  onSurfaceCreated: (callback: () => void) => AssistantSubscription;
  onSurfaceDeleted: (callback: () => void) => AssistantSubscription;
  processMessages: (messages: Array<Record<string, unknown>>) => void;
  getRendererDataModel: () => Record<string, unknown> | undefined;
}
