import { z } from 'zod';

export const providers = ['chatgpt', 'deepseek', 'gemini'] as const;
export type Provider = typeof providers[number];
export const providerSchema = z.enum(providers);
export const chatSchema = z.strictObject({
  images: z.array(z.string().max(2_800_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)).max(4).optional(),
  provider: providerSchema,
  model: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,200}$/),
  input: z.array(z.strictObject({
    role: z.enum(['user','assistant']), content: z.string().trim().min(1).max(32000),
  })).min(1).max(31),
}).refine(({input}) => input.length % 2 === 1 && input.every((m,i) => m.role === (i%2 ? 'assistant' : 'user')));
export type Chat = z.infer<typeof chatSchema>;
export type Account = { status: string; sharing: boolean; label?: string; loginError?: string };
export type AiModel = { slug: string; displayName: string };
