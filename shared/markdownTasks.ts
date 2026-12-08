export type MarkdownTaskStatus = 'todo' | 'doing' | 'done';

export type MarkdownTaskRecord = {
  id: string;
  path: string;
  line: number;
  rawLine: string;
  title: string;
  status: MarkdownTaskStatus;
  dueAt?: string;
};

export type MarkdownTaskUpdateResult =
  | { ok: true; content: string }
  | { ok: false; reason: 'stale' | 'invalid' };

export type MarkdownTaskAppendResult =
  | { ok: true; content: string }
  | { ok: false; reason: 'invalid' };

type LineSegment = {
  text: string;
  eol: '\r\n' | '\n' | '';
};

const MAX_TASK_TITLE_LENGTH = 240;
const TASK_LINE_RE = /^([ \t]*[-*+][ \t]+\[)([ xX/])(\])(.*)$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/gu;
const EMOJI_DUE_RE = /(?:^|\s)📅\s*(\d{4}-\d{2}-\d{2})(?=$|\s)/u;
const AT_DUE_RE = /(?:^|\s)@(\d{4}-\d{2}-\d{2})(?=$|\s)/u;
const BARE_DUE_RE = /(?:^|\s)(\d{4}-\d{2}-\d{2})(?=$|\s)/u;

const STATUS_CHAR: Record<MarkdownTaskStatus, ' ' | '/' | 'x'> = {
  todo: ' ',
  doing: '/',
  done: 'x',
};

function charToStatus(ch: string): MarkdownTaskStatus {
  if (ch === '/') return 'doing';
  if (ch === 'x' || ch === 'X') return 'done';
  return 'todo';
}

function isValidIsoDate(value: string): boolean {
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

function splitPreservingEol(content: string): { bom: string; lines: LineSegment[] } {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? content.slice(1) : content;
  const lines: LineSegment[] = [];
  if (body.length === 0) {
    return { bom, lines };
  }

  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if (code === 0x0d && body.charCodeAt(i + 1) === 0x0a) {
      lines.push({ text: body.slice(start, i), eol: '\r\n' });
      i += 1;
      start = i + 1;
    } else if (code === 0x0a) {
      lines.push({ text: body.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  if (start < body.length) {
    lines.push({ text: body.slice(start), eol: '' });
  }
  return { bom, lines };
}

function joinSegments(bom: string, lines: readonly LineSegment[]): string {
  return bom + lines.map((line) => line.text + line.eol).join('');
}

function detectFrontmatterEnd(lines: readonly LineSegment[]): number {
  if (lines.length < 2) return -1;
  if (!/^---\s*$/u.test(lines[0].text)) return -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)\s*$/u.test(lines[i].text)) {
      return i;
    }
  }
  return -1;
}

function updateFenceState(
  lineText: string,
  fence: { char: '`' | '~'; length: number } | null,
): { char: '`' | '~'; length: number } | null {
  const trimmed = lineText.replace(/^ {0,3}/u, '');
  if (!fence) {
    const openMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/u);
    if (!openMatch) return null;
    const marker = openMatch[1];
    const info = openMatch[2];
    if (marker[0] === '`' && info.includes('`')) return null;
    return { char: marker[0] as '`' | '~', length: marker.length };
  }
  const closeMatch = trimmed.match(/^(`{3,}|~{3,})\s*$/u);
  if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
    return null;
  }
  return fence;
}

function computeCodeBlockMask(lines: readonly LineSegment[]): boolean[] {
  const skipped = new Array<boolean>(lines.length).fill(false);
  const fmEnd = detectFrontmatterEnd(lines);
  let startIndex = 0;
  if (fmEnd >= 0) {
    for (let i = 0; i <= fmEnd; i += 1) skipped[i] = true;
    startIndex = fmEnd + 1;
  }

  let fence: { char: '`' | '~'; length: number } | null = null;
  for (let i = startIndex; i < lines.length; i += 1) {
    const nextFence = updateFenceState(lines[i].text, fence);
    if (fence !== null || nextFence !== null) {
      skipped[i] = true;
    }
    fence = nextFence;
  }
  return skipped;
}

function cleanSingleLineTitle(raw: string): string {
  const collapsed = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/gu, ' ').trim();
  return collapsed.length > MAX_TASK_TITLE_LENGTH
    ? collapsed.slice(0, MAX_TASK_TITLE_LENGTH).trimEnd()
    : collapsed;
}

function extractTitleAndDue(rawAfterBracket: string): { title: string; dueAt?: string; dueToken?: string } {
  const normalized = rawAfterBracket.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (!normalized) return { title: '' };

  for (const pattern of [EMOJI_DUE_RE, AT_DUE_RE, BARE_DUE_RE]) {
    const match = pattern.exec(normalized);
    if (!match) continue;
    const dateStr = match[1];
    if (!isValidIsoDate(dateStr)) continue;
    const withoutDate = (normalized.slice(0, match.index) + ' ' + normalized.slice(match.index + match[0].length))
      .replace(/\s+/gu, ' ')
      .trim();
    const title = cleanSingleLineTitle(withoutDate || normalized);
    const dueToken = withoutDate ? match[0].trim() : undefined;
    return {
      title,
      dueAt: dateStr,
      ...(dueToken !== undefined ? { dueToken } : {}),
    };
  }

  return { title: cleanSingleLineTitle(normalized) };
}

function parseTaskLine(text: string): {
  prefix: string;
  statusChar: string;
  suffix: string;
  title: string;
  status: MarkdownTaskStatus;
  dueAt?: string;
  dueToken?: string;
} | null {
  const match = TASK_LINE_RE.exec(text);
  if (!match) return null;
  const [, prefix, statusChar, bracketClose, rest] = match;
  // Require whitespace right after `]` so `- [x]foo` is not misparsed as a task item.
  if (rest.length === 0 || !/^[ \t]/u.test(rest)) return null;
  const { title, dueAt, dueToken } = extractTitleAndDue(rest);
  if (!title) return null;
  return {
    prefix,
    statusChar,
    suffix: bracketClose + rest,
    title,
    status: charToStatus(statusChar),
    ...(dueAt !== undefined ? { dueAt } : {}),
    ...(dueToken !== undefined ? { dueToken } : {}),
  };
}

export function parseMarkdownTasks(content: string, path: string): MarkdownTaskRecord[] {
  const { lines } = splitPreservingEol(content);
  if (lines.length === 0) return [];
  const skipped = computeCodeBlockMask(lines);
  const records: MarkdownTaskRecord[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (skipped[i]) continue;
    const rawLine = lines[i].text;
    const parsed = parseTaskLine(rawLine);
    if (!parsed) continue;
    const line = i + 1;
    records.push({
      id: `${path}#L${line}`,
      path,
      line,
      rawLine,
      title: parsed.title,
      status: parsed.status,
      ...(parsed.dueAt !== undefined ? { dueAt: parsed.dueAt } : {}),
    });
  }

  return records;
}

export function updateMarkdownTaskStatus(
  content: string,
  line: number,
  expectedRawLine: string,
  nextStatus: MarkdownTaskStatus,
): MarkdownTaskUpdateResult {
  if (!Number.isInteger(line) || line < 1) {
    return { ok: false, reason: 'invalid' };
  }
  const { bom, lines } = splitPreservingEol(content);
  if (line > lines.length) {
    return { ok: false, reason: 'stale' };
  }

  const index = line - 1;
  const target = lines[index];
  if (target.text !== expectedRawLine) {
    return { ok: false, reason: 'stale' };
  }

  const skipped = computeCodeBlockMask(lines);
  if (skipped[index]) {
    return { ok: false, reason: 'invalid' };
  }

  const parsed = parseTaskLine(target.text);
  if (!parsed) {
    return { ok: false, reason: 'invalid' };
  }

  const nextChar = STATUS_CHAR[nextStatus];
  const updatedLines = lines.slice();
  updatedLines[index] = {
    text: `${parsed.prefix}${nextChar}${parsed.suffix}`,
    eol: target.eol,
  };
  return { ok: true, content: joinSegments(bom, updatedLines) };
}

export function updateMarkdownTaskTitle(
  content: string,
  line: number,
  expectedRawLine: string,
  nextTitle: string,
): MarkdownTaskUpdateResult {
  if (!Number.isInteger(line) || line < 1) {
    return { ok: false, reason: 'invalid' };
  }
  const cleanTitle = cleanSingleLineTitle(nextTitle);
  if (!cleanTitle) {
    return { ok: false, reason: 'invalid' };
  }

  const { bom, lines } = splitPreservingEol(content);
  if (line > lines.length) {
    return { ok: false, reason: 'stale' };
  }

  const index = line - 1;
  const target = lines[index];
  if (target.text !== expectedRawLine) {
    return { ok: false, reason: 'stale' };
  }

  const skipped = computeCodeBlockMask(lines);
  if (skipped[index]) {
    return { ok: false, reason: 'invalid' };
  }

  const parsed = parseTaskLine(target.text);
  if (!parsed) {
    return { ok: false, reason: 'invalid' };
  }

  const nextHasDate = extractTitleAndDue(cleanTitle).dueAt !== undefined;
  const preservedDue = parsed.dueToken && !nextHasDate ? ` ${parsed.dueToken}` : '';
  const updatedLines = lines.slice();
  updatedLines[index] = {
    text: `${parsed.prefix}${parsed.statusChar}] ${cleanTitle}${preservedDue}`,
    eol: target.eol,
  };
  return { ok: true, content: joinSegments(bom, updatedLines) };
}

function dominantEol(lines: readonly LineSegment[]): '\r\n' | '\n' {
  let crlf = 0;
  let lf = 0;
  for (const line of lines) {
    if (line.eol === '\r\n') crlf += 1;
    else if (line.eol === '\n') lf += 1;
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function appendMarkdownTask(
  content: string,
  title: string,
  status: MarkdownTaskStatus = 'todo',
  dueAt?: string,
): MarkdownTaskAppendResult {
  const cleanTitle = cleanSingleLineTitle(title);
  if (!cleanTitle) {
    return { ok: false, reason: 'invalid' };
  }

  let cleanDueAt = '';
  if (dueAt !== undefined && dueAt.trim().length > 0) {
    const trimmedDue = dueAt.trim();
    if (!isValidIsoDate(trimmedDue)) {
      return { ok: false, reason: 'invalid' };
    }
    cleanDueAt = trimmedDue;
  }

  const { bom, lines } = splitPreservingEol(content);
  const eol = dominantEol(lines);
  const taskLine = `- [${STATUS_CHAR[status]}] ${cleanTitle}${cleanDueAt ? ` 📅 ${cleanDueAt}` : ''}`;

  if (lines.length === 0) {
    return { ok: true, content: bom + taskLine + eol };
  }

  const lastIndex = lines.length - 1;
  const lastLine = lines[lastIndex];
  const updatedLines = lines.slice();

  if (lastLine.eol === '') {
    updatedLines[lastIndex] = { text: lastLine.text, eol };
    updatedLines.push({ text: taskLine, eol: '' });
  } else {
    updatedLines.push({ text: taskLine, eol });
  }

  return { ok: true, content: joinSegments(bom, updatedLines) };
}
