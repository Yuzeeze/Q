export const QUICK_CAPTURE_MAX_TASK_TITLE = 120;
export const QUICK_CAPTURE_MAX_NOTE_TEXT = 2000;
export const QUICK_CAPTURE_MAX_REVIEW_TOPIC = 200;
export const QUICK_CAPTURE_MAX_MISTAKE_TEXT = 240;
export const QUICK_CAPTURE_MAX_FOCUS_LABEL = 120;
export const QUICK_CAPTURE_MIN_FOCUS_MINUTES = 1;
export const QUICK_CAPTURE_MAX_FOCUS_MINUTES = 180;
export const QUICK_CAPTURE_DEFAULT_FOCUS_MINUTES = 25;
const MAX_CANDIDATES = 8;

export type QuickCaptureCourse = {
  readonly id: string;
  readonly name: string;
};

export type QuickCapturePrefix = 't' | 'n' | 'r' | 'm' | 'f';

export type QuickCaptureTaskIntent = {
  kind: 'task';
  prefix: 't';
  ready: boolean;
  course: QuickCaptureCourse | null;
  courseQuery: string;
  missingCourse: boolean;
  ambiguousCourse: boolean;
  candidates: readonly QuickCaptureCourse[];
  title: string;
  dueAt: string;
  invalidDateToken?: string;
  truncated: boolean;
  error?: string;
};

export type QuickCaptureNoteIntent = {
  kind: 'note';
  prefix: 'n';
  ready: boolean;
  course: QuickCaptureCourse | null;
  courseQuery: string;
  missingCourse: boolean;
  ambiguousCourse: boolean;
  candidates: readonly QuickCaptureCourse[];
  text: string;
  truncated: boolean;
  error?: string;
};

export type QuickCaptureReviewIntent = {
  kind: 'review';
  prefix: 'r';
  ready: boolean;
  topic: string;
  truncated: boolean;
  error?: string;
};

export type QuickCaptureMistakeIntent = {
  kind: 'mistake';
  prefix: 'm';
  ready: boolean;
  text: string;
  truncated: boolean;
  error?: string;
};

export type QuickCaptureFocusIntent = {
  kind: 'focus';
  prefix: 'f';
  ready: boolean;
  minutes: number;
  clamped: boolean;
  label: string;
  truncated: boolean;
  error?: string;
};

export type QuickCaptureIntent =
  | QuickCaptureTaskIntent
  | QuickCaptureNoteIntent
  | QuickCaptureReviewIntent
  | QuickCaptureMistakeIntent
  | QuickCaptureFocusIntent;

type CourseMatchResult = {
  course: QuickCaptureCourse | null;
  missingCourse: boolean;
  ambiguousCourse: boolean;
  candidates: readonly QuickCaptureCourse[];
};

const COMMAND_RE = /^([tnrmf])\s+(.*)$/su;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const CONTROL_SINGLE_LINE_RE = /[\u0000-\u001F\u007F]+/gu;
const CONTROL_MULTILINE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/gu;
const FOCUS_MINUTES_RE = /^([+-]?\d+(?:\.\d+)?)(?:m|min|mins|分|分钟)?$/iu;

const WEEKDAY_MAP: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

function formatLocalDay(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function shiftLocalDay(now: Date, days: number): string {
  // Anchor at local noon so DST shifts never move the calendar date by a day.
  const shifted = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
  shifted.setDate(shifted.getDate() + days);
  return formatLocalDay(shifted);
}

/**
 * Resolves a Chinese/ISO date token (with or without leading `@`) into local `YYYY-MM-DD`.
 * For `@周一..@周日`, when `now` is already that weekday it resolves to next week (+7 days).
 */
export function resolveRelativeDate(token: string, now: Date): string | null {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const cleaned = token.trim().replace(/^@/u, '').trim();
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  if (cleaned === '今天' || lower === 'today') return shiftLocalDay(now, 0);
  if (cleaned === '明天' || lower === 'tomorrow') return shiftLocalDay(now, 1);
  if (cleaned === '后天') return shiftLocalDay(now, 2);
  if (cleaned === '大后天') return shiftLocalDay(now, 3);
  if (cleaned === '下周') return shiftLocalDay(now, 7);

  const nextWeekMatch = cleaned.match(/^下(?:周|星期)([一二三四五六日天])$/u);
  if (nextWeekMatch) {
    const targetDow = WEEKDAY_MAP[nextWeekMatch[1]];
    const todayDow = now.getDay();
    const daysSinceMonday = (todayDow + 6) % 7;
    const nextMondayDelta = 7 - daysSinceMonday;
    const offsetFromMonday = (targetDow + 6) % 7;
    return shiftLocalDay(now, nextMondayDelta + offsetFromMonday);
  }

  const weekdayMatch = cleaned.match(/^(?:周|星期)([一二三四五六日天])$/u);
  if (weekdayMatch) {
    const targetDow = WEEKDAY_MAP[weekdayMatch[1]];
    const todayDow = now.getDay();
    const rawDelta = (targetDow - todayDow + 7) % 7;
    return shiftLocalDay(now, rawDelta === 0 ? 7 : rawDelta);
  }

  const isoMatch = cleaned.match(ISO_DATE_RE);
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1], 10);
    const month = Number.parseInt(isoMatch[2], 10);
    const day = Number.parseInt(isoMatch[3], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const candidate = new Date(year, month - 1, day, 12, 0, 0, 0);
    if (
      candidate.getFullYear() !== year
      || candidate.getMonth() !== month - 1
      || candidate.getDate() !== day
    ) {
      return null;
    }
    return formatLocalDay(candidate);
  }

  return null;
}

function cleanSingleLine(raw: string, maxLength: number): { value: string; truncated: boolean } {
  const normalized = raw.replace(CONTROL_SINGLE_LINE_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxLength) {
    return { value: normalized, truncated: false };
  }
  return { value: normalized.slice(0, maxLength).trimEnd(), truncated: true };
}

function cleanMultiline(raw: string, maxLength: number): { value: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n?/gu, '\n').replace(CONTROL_MULTILINE_RE, '').trim();
  if (normalized.length <= maxLength) {
    return { value: normalized, truncated: false };
  }
  return { value: normalized.slice(0, maxLength).trimEnd(), truncated: true };
}

function normalizeQuery(value: string): string {
  return value.normalize('NFC').trim().toLowerCase();
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  const compactNeedle = needle.replace(/\s+/gu, '');
  if (compactNeedle.length < 2) return false;
  let pos = 0;
  for (const ch of compactNeedle) {
    const found = haystack.indexOf(ch, pos);
    if (found === -1) return false;
    pos = found + ch.length;
  }
  return true;
}

function extractCourseAndBody(
  rest: string,
  courses: readonly QuickCaptureCourse[],
): { courseQuery: string; body: string } {
  const trimmed = rest.trimStart();
  if (!trimmed) return { courseQuery: '', body: '' };

  const firstChar = trimmed[0];
  if (firstChar === '"' || firstChar === "'") {
    const closeIdx = trimmed.indexOf(firstChar, 1);
    if (closeIdx !== -1) {
      return {
        courseQuery: trimmed.slice(1, closeIdx).trim(),
        body: trimmed.slice(closeIdx + 1).trimStart(),
      };
    }
    return { courseQuery: trimmed.slice(1).trim(), body: '' };
  }

  // Match multi-word exact course names first (longest name wins).
  const lowerTrimmed = trimmed.normalize('NFC').toLowerCase();
  const sortedCourses = [...courses].sort((a, b) => b.name.length - a.name.length);
  for (const course of sortedCourses) {
    const cleanName = course.name.normalize('NFC').trim();
    if (!cleanName.includes(' ')) continue;
    const lowerName = cleanName.toLowerCase();
    if (!lowerTrimmed.startsWith(lowerName)) continue;
    const boundary = trimmed.slice(cleanName.length);
    if (boundary.length === 0 || /^\s/u.test(boundary)) {
      return {
        courseQuery: trimmed.slice(0, cleanName.length).trim(),
        body: boundary.trimStart(),
      };
    }
  }

  const spaceMatch = trimmed.match(/^(\S+)(?:\s+(.*))?$/su);
  if (!spaceMatch) return { courseQuery: trimmed, body: '' };
  return { courseQuery: spaceMatch[1], body: spaceMatch[2] ?? '' };
}

function matchCourse(query: string, courses: readonly QuickCaptureCourse[]): CourseMatchResult {
  const q = normalizeQuery(query);
  if (!q) {
    return {
      course: null,
      missingCourse: true,
      ambiguousCourse: false,
      candidates: courses.slice(0, MAX_CANDIDATES),
    };
  }

  const normalized = courses.map((course) => ({
    course,
    id: normalizeQuery(course.id),
    name: normalizeQuery(course.name),
  }));

  const resolveBucket = (matches: typeof normalized): CourseMatchResult | null => {
    if (matches.length === 1) {
      return {
        course: matches[0].course,
        missingCourse: false,
        ambiguousCourse: false,
        candidates: [matches[0].course],
      };
    }
    if (matches.length > 1) {
      return {
        course: null,
        missingCourse: true,
        ambiguousCourse: true,
        candidates: matches.slice(0, MAX_CANDIDATES).map((item) => item.course),
      };
    }
    return null;
  };

  return (
    resolveBucket(normalized.filter((c) => c.name === q || c.id === q))
    ?? resolveBucket(normalized.filter((c) => c.name.startsWith(q) || c.id.startsWith(q)))
    ?? resolveBucket(normalized.filter((c) => c.name.includes(q) || c.id.includes(q)))
    ?? resolveBucket(normalized.filter((c) => isOrderedSubsequence(q, c.name)))
    ?? {
      course: null,
      missingCourse: true,
      ambiguousCourse: false,
      candidates: [],
    }
  );
}

function extractTaskDate(
  body: string,
  now: Date,
): { titleRaw: string; dueAt: string; invalidDateToken?: string } {
  const tokens = body.trim().split(/\s+/u).filter(Boolean);
  let matchedIndex = -1;
  let dueAt = '';
  let invalidDateToken: string | undefined;

  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i];
    if (!token.startsWith('@') || token.length < 2) continue;
    const resolved = resolveRelativeDate(token, now);
    if (resolved) {
      matchedIndex = i;
      dueAt = resolved;
      break;
    }
    if (invalidDateToken === undefined && /^@\d{4}-\d{2}-\d{2}$/u.test(token)) {
      invalidDateToken = token;
    }
  }

  const remaining = matchedIndex >= 0
    ? tokens.filter((_, idx) => idx !== matchedIndex)
    : tokens;

  return {
    titleRaw: remaining.join(' '),
    dueAt,
    ...(invalidDateToken !== undefined ? { invalidDateToken } : {}),
  };
}

function courseErrorMessage(match: CourseMatchResult, courseQuery: string): string | undefined {
  if (!match.missingCourse) return undefined;
  if (!courseQuery) return '请输入课程名。';
  if (match.ambiguousCourse) return `课程“${courseQuery}”匹配到多个候选，请进一步指定。`;
  return `未找到匹配课程“${courseQuery}”。`;
}

export function parseQuickCapture(
  raw: string,
  courses: readonly QuickCaptureCourse[],
  now: Date = new Date(),
): QuickCaptureIntent | null {
  const trimmedStart = raw.replace(/^\s+/u, '');
  const match = trimmedStart.match(COMMAND_RE);
  if (!match) return null;

  const prefix = match[1] as QuickCapturePrefix;
  const rest = match[2];

  if (prefix === 't') {
    const { courseQuery, body } = extractCourseAndBody(rest, courses);
    const courseMatch = matchCourse(courseQuery, courses);
    const { titleRaw, dueAt, invalidDateToken } = extractTaskDate(body, now);
    const { value: title, truncated } = cleanSingleLine(titleRaw, QUICK_CAPTURE_MAX_TASK_TITLE);

    const error = courseErrorMessage(courseMatch, courseQuery)
      ?? (invalidDateToken ? `无效日期：${invalidDateToken}` : undefined)
      ?? (!title ? '请输入任务标题。' : undefined);

    return {
      kind: 'task',
      prefix: 't',
      ready: error === undefined,
      course: courseMatch.course,
      courseQuery,
      missingCourse: courseMatch.missingCourse,
      ambiguousCourse: courseMatch.ambiguousCourse,
      candidates: courseMatch.candidates,
      title,
      dueAt,
      ...(invalidDateToken !== undefined ? { invalidDateToken } : {}),
      truncated,
      ...(error !== undefined ? { error } : {}),
    };
  }

  if (prefix === 'n') {
    const { courseQuery, body } = extractCourseAndBody(rest, courses);
    const courseMatch = matchCourse(courseQuery, courses);
    const { value: text, truncated } = cleanMultiline(body, QUICK_CAPTURE_MAX_NOTE_TEXT);

    const error = courseErrorMessage(courseMatch, courseQuery)
      ?? (!text ? '请输入笔记内容。' : undefined);

    return {
      kind: 'note',
      prefix: 'n',
      ready: error === undefined,
      course: courseMatch.course,
      courseQuery,
      missingCourse: courseMatch.missingCourse,
      ambiguousCourse: courseMatch.ambiguousCourse,
      candidates: courseMatch.candidates,
      text,
      truncated,
      ...(error !== undefined ? { error } : {}),
    };
  }

  if (prefix === 'r') {
    const { value: topic, truncated } = cleanSingleLine(rest, QUICK_CAPTURE_MAX_REVIEW_TOPIC);
    const error = topic ? undefined : '请输入复习卡片主题。';
    return {
      kind: 'review',
      prefix: 'r',
      ready: error === undefined,
      topic,
      truncated,
      ...(error !== undefined ? { error } : {}),
    };
  }

  if (prefix === 'm') {
    const { value: text, truncated } = cleanSingleLine(rest, QUICK_CAPTURE_MAX_MISTAKE_TEXT);
    const error = text ? undefined : '请输入错题或易错点内容。';
    return {
      kind: 'mistake',
      prefix: 'm',
      ready: error === undefined,
      text,
      truncated,
      ...(error !== undefined ? { error } : {}),
    };
  }

  // prefix === 'f'
  const trimmedFocus = rest.trim();
  if (!trimmedFocus) {
    return {
      kind: 'focus',
      prefix: 'f',
      ready: false,
      minutes: QUICK_CAPTURE_DEFAULT_FOCUS_MINUTES,
      clamped: false,
      label: '',
      truncated: false,
      error: '请输入专注分钟数（1–180）。',
    };
  }

  const focusParts = trimmedFocus.match(/^(\S+)(?:\s+(.*))?$/su);
  const minutesToken = focusParts?.[1] ?? '';
  const labelRaw = focusParts?.[2] ?? '';
  const numMatch = minutesToken.match(FOCUS_MINUTES_RE);
  if (!numMatch) {
    const { value: label, truncated } = cleanSingleLine(trimmedFocus, QUICK_CAPTURE_MAX_FOCUS_LABEL);
    return {
      kind: 'focus',
      prefix: 'f',
      ready: false,
      minutes: QUICK_CAPTURE_DEFAULT_FOCUS_MINUTES,
      clamped: false,
      label,
      truncated,
      error: '请输入有效的专注分钟数（1–180）。',
    };
  }

  const parsedNum = Number(numMatch[1]);
  const rounded = Math.round(parsedNum);
  const minutes = Math.max(QUICK_CAPTURE_MIN_FOCUS_MINUTES, Math.min(QUICK_CAPTURE_MAX_FOCUS_MINUTES, rounded));
  const clamped = !Number.isFinite(parsedNum) || rounded !== minutes;
  const { value: label, truncated } = cleanSingleLine(labelRaw, QUICK_CAPTURE_MAX_FOCUS_LABEL);

  return {
    kind: 'focus',
    prefix: 'f',
    ready: true,
    minutes,
    clamped,
    label,
    truncated,
  };
}
