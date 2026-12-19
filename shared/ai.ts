import { z } from 'zod';

export const providers = ['chatgpt', 'deepseek', 'gemini'] as const;
export type Provider = typeof providers[number];
export const providerSchema = z.enum(providers);

export const aiRectSchema = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().gt(0).max(1),
  h: z.number().gt(0).max(1),
});
export type AiRect = z.infer<typeof aiRectSchema>;

export const aiAnchorSchema = z.strictObject({
  kind: z.enum(['markdown', 'pdf']),
  rootId: z.string().min(1).max(120),
  path: z.string().min(1).max(1000),
  title: z.string().min(1).max(200),
  page: z.number().int().min(1).max(100000).optional(),
  heading: z.string().min(1).max(200).optional(),
  excerpt: z.string().min(1).max(500).optional(),
  rect: aiRectSchema.optional(),
});
export type AiAnchor = z.infer<typeof aiAnchorSchema>;

// Strictly excludes local source anchors / filesystem paths so they can never be sent to AI providers.
export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = typeof reasoningEfforts[number];

export const chatSchema = z.strictObject({
  reasoningEffort: z.enum(reasoningEfforts).optional(),
  images: z.array(z.string().max(2_800_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)).max(4).optional(),
  provider: providerSchema,
  model: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,200}$/),
  input: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().trim().min(1).max(32000),
  })).min(1).max(31),
}).refine(chat => !chat.reasoningEffort || chat.provider === "chatgpt").refine(({ input }) => input.length % 2 === 1 && input.every((m, i) => m.role === (i % 2 ? 'assistant' : 'user')));

export type Chat = z.infer<typeof chatSchema>;
export type Account = { status: string; sharing: boolean; label?: string; loginError?: string; accountId?: string };
export type AiModel = { slug: string; displayName: string; reasoningEfforts?: string[] };

export type AiThreadAnchors = Record<string, AiAnchor[]>;

export type AiThreadSummary = {
  id: string;
  provider: Provider;
  model: string;
  title: string;
  courseId?: string;
  courseName?: string;
  accountId?: string;
  updatedAt: number;
  turnCount: number;
  anchors?: AiThreadAnchors;
  legacy?: boolean;
};

export type AiSavedThread = {
  id?: string;
  provider: Provider;
  model: string;
  title: string;
  courseId?: string;
  courseName?: string;
  accountId?: string;
  updatedAt?: number;
  anchors?: AiThreadAnchors;
  input: Array<{ role: 'user' | 'assistant'; content: string }>;
};
