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
  surface: z.enum(['markdown', 'pdf', 'web', 'card', 'free']),
  rootId: z.string().min(1).max(120).optional(),
  path: z.string().min(1).max(1000).optional(),
  resourceId: z.string().min(1).max(120).optional(),
  url: z.string().min(1).max(2048).optional(),
  title: z.string().min(1).max(200),
  page: z.number().int().min(1).max(100000).optional(),
  heading: z.string().min(1).max(200).optional(),
  quote: z.string().max(4000),
  contextSnippet: z.string().max(6000),
  rect: aiRectSchema.optional(),
  parentCardId: z.string().min(1).max(80).optional(),
  isVideo: z.boolean().optional(),
  timestampSec: z.number().min(0).max(86400 * 7).optional(),
  episode: z.string().max(80).optional(),
  episodeTitle: z.string().max(200).optional(),
  scrollY: z.number().min(0).max(500000).optional(),
  textPrefix: z.string().max(120).optional(),
  textSuffix: z.string().max(120).optional(),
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
  dockSide: z.enum(['left', 'right']).optional(),
});
export type StudioFrame = z.infer<typeof studioFrameSchema>;

export const studioEdgeSchema = z.strictObject({
  id: z.string().min(1).max(80),
  fromCardId: z.string().min(1).max(80),
  toCardId: z.string().min(1).max(80),
  kind: z.enum(['parent', 'related', 'manual']),
  score: z.number().min(0).max(1).optional(),
  label: z.string().max(40).optional(),
});
export type StudioEdge = z.infer<typeof studioEdgeSchema>;

export const studioCardSchema = z.strictObject({
  id: z.string().min(1).max(80),
  kind: z.enum(['qa', 'note']),
  provider: providerSchema,
  model: z.string().max(200),
  templateId: z.string().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  /** Set once the user renames the card; auto-titling after an answer must never overwrite it. */
  userTitled: z.boolean().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  source: studioSourceSchema,
  extraSources: z.array(studioSourceSchema).max(8).optional(),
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
  edges: z.array(studioEdgeSchema).max(400).optional(),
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

const SENSITIVE_OR_TRACKING_PARAM_RE =
  /^(token|access_token|refresh_token|id_token|auth|authorization|sig|signature|sign|key|apikey|api_key|secret|password|passwd|pwd|session|sessionid|sessdata|bili_jct|dedeuserid|cookie|credential|ticket|jwt|oauth|code|state|nonce|email|phone|mobile|vd_source|spm_id_from|from_spmid|share_source|share_medium|share_plat|share_session_id|share_tag|bbid|ts|utm_[a-z0-9_]+|fbclid|gclid)$/i;

/**
 * Sanitizes a web/video URL before storing it locally in encrypted StudioSource anchors.
 * Keeps http(s) URLs and playback/navigation query params (such as Bilibili `p`, YouTube `v`/`list`/`index`, `t`, `page`),
 * while stripping authentication tokens, session secrets, credentials, and noisy tracking params.
 */
export function sanitizeWebUrlForStorage(rawUrl?: string | null): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  parsed.username = '';
  parsed.password = '';
  const kept = new URLSearchParams();
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_OR_TRACKING_PARAM_RE.test(k)) continue;
    if (/(token|secret|password|passwd|auth|cookie|sess|credential|signature|apikey)/i.test(k)) continue;
    kept.append(k, v);
  }
  const qs = kept.toString();
  parsed.search = qs ? `?${qs}` : '';
  return parsed.toString().slice(0, 2048);
}

/**
 * Extracts a compact episode / part label from a course video URL (e.g. Bilibili `?p=2` -> `P2`, YouTube `?index=3` -> `P3`).
 */
export function extractEpisodeFromUrl(rawUrl?: string | null): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const p = parsed.searchParams.get('p') || parsed.searchParams.get('part');
  if (p && /^[0-9]{1,4}$/.test(p.trim())) return `P${p.trim()}`;
  const ep = parsed.searchParams.get('ep') || parsed.searchParams.get('episode');
  if (ep && /^[a-zA-Z0-9_-]{1,24}$/.test(ep.trim())) {
    return /^[0-9]+$/.test(ep.trim()) ? `EP${ep.trim()}` : ep.trim().toUpperCase();
  }
  const idx = parsed.searchParams.get('index');
  if (idx && /^[0-9]{1,4}$/.test(idx.trim()) && parsed.searchParams.has('list')) {
    return `P${idx.trim()}`;
  }
  const pathEp = parsed.pathname.match(/\/(?:ep|episode|part|lecture)[/_-]?([0-9]{1,4})(?:\/|$)/i);
  if (pathEp) return `P${pathEp[1]}`;
  return undefined;
}

export function formatMediaTimestamp(sec?: number | null): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const AUTO_TITLE_MAX = 30;
const TITLE_QUESTION_MAX = 600;
const TITLE_ANSWER_MAX = 2000;

function clipAutoTitle(text: string): string {
  const clean = text
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/^["“「『](.*)["”」』]$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > AUTO_TITLE_MAX ? `${clean.slice(0, AUTO_TITLE_MAX).trim()}…` : clean;
}

/**
 * Normalizes a title candidate (model reply or local fallback): the first Markdown heading, else
 * the first meaningful line outside code fences, stripped of markers, quotes and length.
 */
export function deriveCardTitle(reply: string): string {
  let inFence = false;
  let fallback = '';
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) return clipAutoTitle(heading[1]);
    if (!fallback) fallback = line;
  }
  return clipAutoTitle(fallback);
}

/**
 * Prompt for model-generated card titles. Sends only the visible question/answer text (already free
 * of local paths and URLs by construction) and asks for a bare title.
 */
export function buildTitlePrompt(question: string, answer: string): string {
  return [
    '请为下面这段问答拟一个简短标题：不超过 16 个字，只输出标题本身，不要引号、句号或任何解释。',
    `【问题】\n${question.trim().slice(0, TITLE_QUESTION_MAX)}`,
    `【回答】\n${answer.trim().slice(0, TITLE_ANSWER_MAX)}`,
  ].join('\n\n');
}

/**
 * Builds the prompt sent to AI from a template and a StudioSource.
 * Privacy invariant: NEVER includes local filesystem paths (`rootId`, `path`), URLs (`url`),
 * or unselected webpage content (`web` sources strictly ignore `contextSnippet`).
 */
export function buildTemplatePrompt(template: StudioTemplate, source: StudioSource, customQuestion?: string): string {
  const sections: string[] = [];
  if (source.quote.trim()) {
    sections.push(`【选中片段】\n${source.quote.trim()}`);
  }
  const allowContext = source.surface !== 'web';
  if (allowContext && source.contextSnippet.trim() && source.contextSnippet.trim() !== source.quote.trim()) {
    sections.push(`【所在段落/上下文】\n${source.contextSnippet.trim().slice(0, 2400)}`);
  }
  const instruction = customQuestion?.trim() || template.body.trim() || '请帮我理解上述内容。';
  sections.push(`【问题】\n${instruction}`);
  return sections.join('\n\n').slice(0, 31000);
}

/**
 * Builds a follow-up user turn when additional selected text (from web/PDF/Markdown) is staged onto an existing QA card.
 * Only sends the explicitly chosen quote and user's question—never local paths or raw URLs.
 */
export function buildFollowUpWithStagedContext(
  question: string,
  staged?: { quote?: string; label?: string },
): string {
  const cleanQuestion = question.trim();
  const cleanQuote = staged?.quote?.trim() ?? '';
  if (!cleanQuote) return cleanQuestion;
  const header = staged?.label?.trim() ? `【补充引用 · ${staged.label.trim().slice(0, 80)}】` : '【补充引用】';
  const body = `${header}\n${cleanQuote.slice(0, 3500)}\n\n【追问】\n${cleanQuestion || '请结合上述补充内容继续解答。'}`;
  return body.slice(0, 31000);
}
