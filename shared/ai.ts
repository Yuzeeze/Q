import { z } from 'zod';
import { idSchema, relativePathSchema, titleSchema, webUrlSchema } from './actions.ts';

export const contextScopes = {
  selection: '仅选中片段',
  section: '当前页 / 当前章节',
  'outline-plus-selection': '目录大纲 + 选区',
} as const;
export const contextScopeSchema = z.enum(['selection', 'section', 'outline-plus-selection']);
export type ContextScope = z.infer<typeof contextScopeSchema>;

export const sourceAnchorSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pdf'),
    rootId: idSchema,
    path: relativePathSchema,
    title: titleSchema,
    page: z.number().int().min(1).max(1_000_000),
    section: z.string().max(160).default(''),
    quote: z.string().max(1200).default(''),
  }),
  z.strictObject({
    kind: z.literal('markdown'),
    rootId: idSchema,
    path: relativePathSchema,
    title: titleSchema,
    line: z.number().int().min(1).max(1_000_000),
    heading: z.string().max(160).default(''),
    quote: z.string().max(1200).default(''),
  }),
]);
export type SourceAnchor = z.infer<typeof sourceAnchorSchema>;

export const aiSkillSchema = z.strictObject({
  id: idSchema,
  label: titleSchema,
  instruction: z.string().trim().min(1).max(1200),
});
export type AiSkill = z.infer<typeof aiSkillSchema>;

export const defaultAiSkills: AiSkill[] = [
  {
    id: 'explain-step',
    label: '解释这一步',
    instruction: '请逐步拆解这段材料中的关键推导或逻辑跳步，用直觉与严谨定义结合的方式讲清「为什么这一步成立」，必要时使用 LaTeX 公式。',
  },
  {
    id: 'example-counterexample',
    label: '举例子/反例',
    instruction: '请针对这段概念给出一个最直观的正例和一个容易踩坑的反例（边界情况），帮助辨析前提条件为什么不能省略。',
  },
  {
    id: 'socratic',
    label: '苏格拉底引导',
    instruction: '请使用苏格拉底式启发教学：不要直接给出完整答案或源码，先明确当前核心问题，每次只提 1 个引导性小问题或小提示，带我一步步自己推导出来。',
  },
  {
    id: 'quiz',
    label: '出 2 道辨析题',
    instruction: '请围绕这段内容出 2 道能检验是否真正理解（而非死记硬背）的概念辨析或小推导题；先只给题目，等我作答后再给解析。',
  },
  {
    id: 'debug-hint',
    label: '排查思路',
    instruction: '请分析这段代码或报错可能的原因并给出排查方向与最小复现检验步骤，先不要直接贴出完整修改后的代码。',
  },
];

export const webAiTargetSchema = z.strictObject({
  id: idSchema,
  name: titleSchema,
  url: webUrlSchema,
});
export type WebAiTarget = z.infer<typeof webAiTargetSchema>;

export const defaultWebAiTargets: WebAiTarget[] = [
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app' },
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai/new' },
  { id: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com/' },
];

export const aiPreferencesSchema = z.strictObject({
  webTargets: z.array(webAiTargetSchema).max(16).default(defaultWebAiTargets),
  defaultWebTargetId: idSchema.nullable().default('gemini'),
  skills: z.array(aiSkillSchema).max(20).default(defaultAiSkills),
  defaultScope: contextScopeSchema.default('selection'),
  defaultProviderId: idSchema.nullable().default(null),
}).superRefine((prefs, context) => {
  const targetIds = new Set(prefs.webTargets.map(({ id }) => id));
  if (targetIds.size !== prefs.webTargets.length) {
    context.addIssue({ code: 'custom', message: '网页 AI 预设 ID 重复', path: ['webTargets'] });
  }
  const skillIds = new Set(prefs.skills.map(({ id }) => id));
  if (skillIds.size !== prefs.skills.length) {
    context.addIssue({ code: 'custom', message: 'AI 技能 ID 重复', path: ['skills'] });
  }
});
export type AiPreferences = z.infer<typeof aiPreferencesSchema>;

export const defaultAiPreferences: AiPreferences = {
  webTargets: defaultWebAiTargets,
  defaultWebTargetId: 'gemini',
  skills: defaultAiSkills,
  defaultScope: 'selection',
  defaultProviderId: null,
};

export const aiBaseUrlSchema = z.string().trim().min(1).max(600).refine((value) => {
  if (value.includes('\\') || /[\x00-\x1f\x7f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch {
    return false;
  }
}, 'API 地址仅支持 HTTPS，或本机回环 http://127.0.0.1 / http://localhost（如 Ollama）');

export const aiProviderInputSchema = z.strictObject({
  id: idSchema,
  name: titleSchema,
  baseUrl: aiBaseUrlSchema,
  model: z.string().trim().min(1).max(160),
  apiKey: z.string().trim().max(400).optional(),
});
export type AiProviderInput = z.infer<typeof aiProviderInputSchema>;

export const aiProviderPublicSchema = z.strictObject({
  id: idSchema,
  name: titleSchema,
  baseUrl: aiBaseUrlSchema,
  model: z.string().trim().min(1).max(160),
  hasKey: z.boolean(),
  keyHint: z.string().max(32),
});
export type AiProviderPublic = z.infer<typeof aiProviderPublicSchema>;

export const aiMessageSchema = z.strictObject({
  id: idSchema,
  role: z.enum(['user', 'assistant']),
  content: z.string().max(64_000),
  createdAt: z.string().max(40),
  anchor: sourceAnchorSchema.nullable().default(null),
  scope: contextScopeSchema.nullable().default(null),
  skillLabel: z.string().max(120).default(''),
  model: z.string().max(160).default(''),
});
export type AiMessage = z.infer<typeof aiMessageSchema>;

export const courseChatSchema = z.strictObject({
  courseId: idSchema,
  messages: z.array(aiMessageSchema).max(200),
});
export type CourseChat = z.infer<typeof courseChatSchema>;

export const aiChatRequestSchema = z.strictObject({
  providerId: idSchema,
  courseId: idSchema,
  courseName: titleSchema,
  courseRole: z.string().max(2000).default(''),
  userMessage: z.string().trim().min(1).max(12_000),
  skillLabel: z.string().max(120).default(''),
  skillInstruction: z.string().max(1200).default(''),
  scope: contextScopeSchema.nullable().default(null),
  contextText: z.string().max(24_000).default(''),
  anchor: sourceAnchorSchema.nullable().default(null),
});
export type AiChatRequest = z.infer<typeof aiChatRequestSchema>;

export function formatAnchorLabel(anchor: SourceAnchor): string {
  if (anchor.kind === 'pdf') {
    return anchor.title + (anchor.section ? ' · ' + anchor.section : '') + ' · 第 ' + anchor.page + ' 页';
  }
  return anchor.title + (anchor.heading ? ' · ' + anchor.heading : '') + ' · 第 ' + anchor.line + ' 行';
}

export function formatAnchorCitation(anchor: SourceAnchor): string {
  if (anchor.kind === 'pdf') {
    return '> 来源：' + anchor.path + (anchor.section ? '（' + anchor.section + '）' : '') + ' · p.' + anchor.page;
  }
  return '> 来源：' + anchor.path + (anchor.heading ? '（' + anchor.heading + '）' : '') + ' · L' + anchor.line;
}

export function assembleStudyPrompt(input: {
  courseName: string;
  courseRole?: string;
  currentTopic?: string;
  skill?: Pick<AiSkill, 'label' | 'instruction'>;
  scope?: ContextScope | null;
  anchor?: SourceAnchor | null;
  contextText?: string;
  userQuestion?: string;
}): string {
  const parts: string[] = [];
  parts.push('【学习课程】' + input.courseName + (input.currentTopic ? '（当前进度：' + input.currentTopic + '）' : ''));
  if (input.courseRole?.trim()) parts.push('【助教角色】' + input.courseRole.trim());
  if (input.anchor) parts.push('【原文来源】' + formatAnchorLabel(input.anchor));
  if (input.contextText?.trim()) {
    const scopeText = input.scope ? '（范围：' + contextScopes[input.scope] + '）' : '';
    parts.push('【参考材料' + scopeText + '】\n' + input.contextText.trim());
  }
  if (input.skill) {
    parts.push('【本次要求 · ' + input.skill.label + '】\n' + input.skill.instruction);
  }
  if (input.userQuestion?.trim()) {
    parts.push('【我的问题】\n' + input.userQuestion.trim());
  }
  return parts.join('\n\n');
}
