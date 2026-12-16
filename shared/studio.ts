import { z } from 'zod';
import { aiRectSchema, providerSchema } from './ai.ts';

export const studioTemplateSchema = z.strictObject({
  id: z.string().min(1).max(80),
  title: z.string().trim().min(1).max(40),
  body: z.string().trim().max(1000),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  kind: z.enum(['ask', 'custom', 'note']),
  enabled: z.boolean(),
  builtIn: z.boolean().optional(),
});
export type StudioTemplate = z.infer<typeof studioTemplateSchema>;

export const studioSourceSchema = z.strictObject({
  surface: z.enum(['markdown', 'pdf', 'card', 'free']),
  rootId: z.string().min(1).max(120).optional(),
  path: z.string().min(1).max(1000).optional(),
  title: z.string().min(1).max(200),
  page: z.number().int().min(1).max(100000).optional(),
  heading: z.string().min(1).max(200).optional(),
  quote: z.string().max(4000),
  contextSnippet: z.string().max(6000),
  rect: aiRectSchema.optional(),
  parentCardId: z.string().min(1).max(80).optional(),
});
export type StudioSource = z.infer<typeof studioSourceSchema>;

export const studioFrameSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().min(240).max(1200),
  h: z.number().min(160).max(1200),
  z: z.number().int().min(1).max(100000),
  collapsed: z.boolean(),
  open: z.boolean(),
});
export type StudioFrame = z.infer<typeof studioFrameSchema>;

export const studioCardSchema = z.strictObject({
  id: z.string().min(1).max(80),
  kind: z.enum(['qa', 'note']),
  provider: providerSchema,
  model: z.string().max(200),
  templateId: z.string().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  source: studioSourceSchema,
  messages: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(32000),
  })).max(80),
  noteText: z.string().max(32000).optional(),
  frame: studioFrameSchema,
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
});
export type StudioCard = z.infer<typeof studioCardSchema>;

export const studioStateSchema = z.strictObject({
  version: z.literal(1),
  courseId: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/),
  viewport: z.strictObject({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  templates: z.array(studioTemplateSchema).min(1).max(24),
  cards: z.array(studioCardSchema).max(200),
});
export type StudioState = z.infer<typeof studioStateSchema>;

export const DEFAULT_STUDIO_TEMPLATES: StudioTemplate[] = [
  {
    id: 'tpl-solve',
    title: '解题推导',
    body: '按规范例题格式一步步完成这道题，标出关键转化与易错点。',
    color: '#C2592B',
    kind: 'ask',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'tpl-concept',
    title: '概念 / 变量',
    body: '解释选中符号、变量或概念的类型、直觉含义与在这段内容中的作用。',
    color: '#0F766E',
    kind: 'ask',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'tpl-why',
    title: '为什么成立',
    body: '解释选中部分为什么成立，补全跳过的中间步骤，并举一个极简小例子。',
    color: '#2F6798',
    kind: 'ask',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'tpl-socratic',
    title: '苏格拉底引导',
    body: '不要直接给最终答案，只提出 1–2 个递进的小问题引导我自己想通关键一步。',
    color: '#6D4AFF',
    kind: 'ask',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'tpl-custom',
    title: '自定义提问',
    body: '在画布打开问答卡片并带入上下文，由我自己输入具体问题再发送。',
    color: '#9A6700',
    kind: 'custom',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'tpl-note',
    title: '划词便签',
    body: '在画布上锚定一张可编辑便签卡片，不发送给 AI。',
    color: '#CA8A04',
    kind: 'note',
    enabled: true,
    builtIn: true,
  },
];

export function defaultStudioState(courseId: string): StudioState {
  return {
    version: 1,
    courseId,
    viewport: { x: 0, y: 0 },
    templates: DEFAULT_STUDIO_TEMPLATES.map((t) => ({ ...t })),
    cards: [],
  };
}

export function sanitizeCourseKey(courseId?: string): string {
  const clean = (courseId ?? 'global').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return clean || 'global';
}

export function buildTemplatePrompt(template: StudioTemplate, source: StudioSource, customQuestion?: string): string {
  const sections: string[] = [];
  if (source.quote.trim()) {
    sections.push(`【选中片段】\n${source.quote.trim()}`);
  }
  if (source.contextSnippet.trim() && source.contextSnippet.trim() !== source.quote.trim()) {
    sections.push(`【所在段落/上下文】\n${source.contextSnippet.trim().slice(0, 2400)}`);
  }
  const instruction = customQuestion?.trim() || template.body.trim() || '请帮我理解上述内容。';
  sections.push(`【问题】\n${instruction}`);
  return sections.join('\n\n').slice(0, 31000);
}
