import type { AiAnchor, Provider } from '../../../shared/ai.ts';
import type { FileLocation } from '../../../shared/actions.ts';

export interface IncomingAiPayload {
  id: number;
  text?: string;
  image?: string;
  anchor?: AiAnchor;
}

export interface AssistantJumpTarget {
  id: number;
  provider?: Provider;
  threadId?: string;
  turnIndex?: number;
}

export type AssistantProps = {
  close: () => void;
  quote?: () => Promise<string | { text: string; anchor?: AiAnchor }>;
  insert?: (text: string) => void;
  pageImage?: () => HTMLCanvasElement | null;
  onStartCrop?: () => void;
  cropping?: boolean;
  incoming?: IncomingAiPayload;
  courseContext?: { id: string; name: string };
  sourceLocation?: FileLocation;
  onJumpAnchor?: (anchor: AiAnchor) => void;
  jumpTarget?: AssistantJumpTarget;
  onAnchorsChanged?: (anchors: AiAnchor[]) => void;
};
