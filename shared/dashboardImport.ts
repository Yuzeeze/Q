import { relativePathSchema } from './actions.ts';
import { dashboardEntryLimit, dashboardEntrySchema } from './homeWidgets.ts';
import type { DashboardEntry, InsightSource } from './homeWidgets.ts';

type Dict = Record<string, unknown>;

const MAX_URL_LENGTH = 1600;
const MAX_EPOCH_MS = 8.64e15;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/u;
const AUTHORITY_AT_RE = /^(?:[a-z][a-z0-9+.-]*:)?[/\\]{2}[^/?#]*@/iu;

function asObject(value: unknown): Dict | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Dict
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstString(...values: unknown[]): string {
  return values.map(asString).find(Boolean) ?? '';
}

function isValidIsoDay(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  if (!match) return false;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day
  );
}

export function webAddress(value: string, base?: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return undefined;
  if (AUTHORITY_AT_RE.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed, base);
    if (
      (url.protocol === 'http:' || url.protocol === 'https:')
      && Boolean(url.hostname)
      && !url.username
      && !url.password
      && url.href.length <= MAX_URL_LENGTH
    ) {
      return url.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function dateValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
      return isValidIsoDay(trimmed) ? trimmed : undefined;
    }
  }
  const timestamp = typeof value === 'number' ? value : Date.parse(asString(value));
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= MAX_EPOCH_MS
    ? new Date(timestamp).toISOString()
    : undefined;
}

function notePath(value: unknown): string | undefined {
  const normalized = asString(value).replaceAll('\\', '/');
  return /\.md$/iu.test(normalized) && relativePathSchema.safeParse(normalized).success
    ? normalized
    : undefined;
}

function buildEntry(
  id: string,
  title: string,
  body = '',
  date?: unknown,
  status = '',
  path?: unknown,
): DashboardEntry | undefined {
  if (!title) return undefined;
  const candidate = {
    id: id.slice(0, 150),
    title: title.slice(0, 240),
    body: body.slice(0, 600) || undefined,
    at: dateValue(date),
    status: status.slice(0, 80) || undefined,
    path: notePath(path),
  };
  const parsed = dashboardEntrySchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function parseDuoweiEntries(doc: Dict, wechat = false): DashboardEntry[] {
  if (!Array.isArray(doc.fields) || !Array.isArray(doc.records)) {
    throw new Error('请选择有效的 .duowei 表格。');
  }
  const fields = doc.fields.map(asObject).filter((field): field is Dict => Boolean(field && asString(field.id)));
  const find = (pattern: RegExp) => fields.find((field) => pattern.test(firstString(field.name, field.id)));
  const titleField = find(wechat ? /标题|内容|消息|title|content/iu : /标题|任务|事项|title|task/iu)
    ?? fields.find((field) => field.id === doc.titleFieldId)
    ?? fields.find((field) => field.type === 'text')
    ?? fields[0];
  const statusField = find(/状态|整理|status/iu);
  const dateField = find(/截止|到期|日期|时间|due|date|time/iu)
    ?? fields.find((field) => field.type === 'date');
  const bodyField = find(/备注|说明|摘要|转写|description|notes|transcript/iu);

  const valueOf = (row: Dict, field?: Dict) => (field ? row[asString(field.id)] : undefined);
  const labelOf = (row: Dict, field?: Dict): string => {
    const value = valueOf(row, field);
    const optionName = asArray(field?.options)
      .map(asObject)
      .find((option) => option?.id === value)?.name;
    return firstString(optionName, value);
  };

  return doc.records.flatMap((rawRow, index) => {
    const row = asObject(rawRow);
    const values = asObject(row?.values);
    if (!row || !values) return [];
    const item = buildEntry(
      firstString(row.id) || `row-${index}`,
      labelOf(values, titleField),
      labelOf(values, bodyField),
      valueOf(values, dateField) ?? row.updatedAt ?? row.createdAt,
      labelOf(values, statusField),
      row.notePath,
    );
    return item ? [item] : [];
  });
}

export function parseAnnotationEntries(doc: Dict): DashboardEntry[] {
  const records = asObject(doc.records);
  const questions = asObject(doc.questions);
  const annotations = Array.isArray(doc.annotations) ? doc.annotations : undefined;
  if (!records && !questions && !annotations) {
    throw new Error('请选择批注中心 index.json、question-bank.json 或原文批注 JSON。');
  }

  const results: DashboardEntry[] = [];
  const push = (item?: DashboardEntry) => {
    if (item) results.push(item);
  };

  for (const [id, raw] of Object.entries(records ?? {})) {
    const row = asObject(raw);
    if (!row) continue;
    const excerpt = asObject(asArray(row.savedExcerpts)[0]);
    push(buildEntry(
      id,
      firstString(row.userNote, row.ocrText, excerpt?.title, excerpt?.originalText, row.aiSummary, id),
      firstString(row.ocrText, row.aiSummary),
      row.updatedAt ?? row.createdAt,
      firstString(row.status, '批注'),
      excerpt?.sourcePath ?? row.cardPath,
    ));
  }

  for (const [id, raw] of Object.entries(questions ?? {})) {
    const row = asObject(raw);
    if (!row) continue;
    const review = asObject(row.review);
    push(buildEntry(
      `question-${id}`,
      asString(row.stem),
      asString(row.answer),
      review?.dueAt ?? row.updatedAt,
      review?.mastered === true ? '已掌握' : '待复习',
      asObject(asArray(row.sources)[0])?.path,
    ));
  }

  for (const [index, raw] of (annotations ?? []).entries()) {
    const row = asObject(raw);
    if (!row) continue;
    push(buildEntry(
      firstString(row.id, `annotation-${index}`),
      firstString(row.selectedText, row.note),
      asString(row.note),
      row.updatedAt ?? row.createdAt,
      '原文批注',
      doc.sourcePath,
    ));
  }

  return results;
}

export function parseWechatEntries(doc: Dict): DashboardEntry[] {
  if (Array.isArray(doc.fields)) {
    return parseDuoweiEntries(doc, true);
  }
  const msg = asObject(doc.message);
  if (!msg) {
    throw new Error('请选择 WeChat2Ob 消息日志 JSON，或微信收件箱 .duowei 文件。');
  }
  const receiptEntry = Object.entries(asObject(doc.receipts) ?? {})
    .find(([key]) => key.startsWith('notes:'));
  const item = buildEntry(
    firstString(doc.key, msg.receivedAt, msg.title, msg.content) || 'message',
    firstString(msg.title, msg.content, msg.transcript, '微信消息'),
    firstString(msg.transcript, msg.content),
    msg.receivedAt,
    firstString(msg.kind, '微信'),
    asObject(receiptEntry?.[1])?.path,
  );
  return item ? [item] : [];
}

export function parseDashboardSourceDocument(kind: InsightSource, doc: Dict): DashboardEntry[] {
  switch (kind) {
    case 'duowei':
      return parseDuoweiEntries(doc, false);
    case 'wechat':
      return parseWechatEntries(doc);
    case 'annotations':
      return parseAnnotationEntries(doc);
  }
}

export type DashboardImportSource = {
  name: string;
  text: string;
};

export type DashboardImportResult = {
  entries: DashboardEntry[];
  total: number;
};

export function parseDashboardImport(
  kind: InsightSource,
  sources: readonly DashboardImportSource[],
): DashboardImportResult {
  const results = new Map<string, DashboardEntry>();

  for (const [index, source] of sources.entries()) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(source.text);
    } catch {
      throw new Error(`${source.name} 的 JSON 格式无效。`);
    }
    const doc = asObject(parsedJson);
    if (!doc) {
      throw new Error(`${source.name} 的 JSON 结构无效。`);
    }
    const rows = parseDashboardSourceDocument(kind, doc);
    for (const row of rows) {
      const id = `${index}:${row.id}`.slice(0, 150);
      results.set(id, { ...row, id });
    }
  }

  const all = [...results.values()];
  all.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return {
    entries: all.slice(0, dashboardEntryLimit),
    total: all.length,
  };
}
