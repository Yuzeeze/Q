const PUNCT_RE = /\p{P}/u;
const SPACE_RE = /\s/u;
const CJK_OR_FW_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F“”‘’]/u;

const DEFAULT_SENTINEL = '\uE000';

function pickSentinel(source: string): string {
  for (let code = 0xe000; code <= 0xe0ff; code++) {
    const ch = String.fromCharCode(code);
    if (!source.includes(ch)) return ch;
  }
  return DEFAULT_SENTINEL;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let j = index - 1; j >= 0 && text[j] === '\\'; j--) backslashes++;
  return backslashes % 2 === 1;
}

function findInlineCodeEnd(text: string, start: number, tickCount: number): number {
  let j = start;
  while (j < text.length) {
    if (text[j] === '\r' || text[j] === '\n') {
      if (/^\r?\n[ \t]*(?:>[ \t]*)*\r?\n/.test(text.slice(j))) return -1;
    }
    if (text[j] === '`') {
      let run = 0;
      while (j + run < text.length && text[j + run] === '`') run++;
      if (run === tickCount) return j;
      j += run;
      continue;
    }
    j++;
  }
  return -1;
}

function findUnescapedDelimiter(text: string, start: number, delim: string, allowBlankLine: boolean): number {
  let j = start;
  while (j < text.length) {
    if (!allowBlankLine && (text[j] === '\r' || text[j] === '\n')) {
      if (/^\r?\n[ \t]*(?:>[ \t]*)*\r?\n/.test(text.slice(j))) return -1;
    }
    if (text[j] === '\\') {
      j += 2;
      continue;
    }
    if (text.startsWith(delim, j)) return j;
    j++;
  }
  return -1;
}

function needsOpenFix(before: string, after: string): boolean {
  if (!before || !after) return false;
  if (SPACE_RE.test(before) || PUNCT_RE.test(before)) return false;
  if (!PUNCT_RE.test(after)) return false;
  return CJK_OR_FW_RE.test(before) || CJK_OR_FW_RE.test(after);
}

function needsCloseFix(before: string, after: string): boolean {
  if (!before || !after) return false;
  if (!PUNCT_RE.test(before)) return false;
  if (SPACE_RE.test(after) || PUNCT_RE.test(after)) return false;
  return CJK_OR_FW_RE.test(before) || CJK_OR_FW_RE.test(after);
}

function transformPlainSegment(text: string, sentinel: string): { text: string; changed: boolean } {
  let out = '';
  let i = 0;
  let changed = false;
  // Track open/close parity per delimiter length within each paragraph so a closing
  // `**` before CJK punctuation (e.g. `**结论**。`) is never misclassified as an opener.
  const openDepth: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  const resetParity = () => {
    openDepth[1] = 0;
    openDepth[2] = 0;
    openDepth[3] = 0;
  };

  while (i < text.length) {
    const ch = text[i];

    // Blank lines terminate inline emphasis in CommonMark
    if (ch === '\r' || ch === '\n') {
      const blank = /^\r?\n[ \t]*(?:>[ \t]*)*\r?\n/.exec(text.slice(i));
      if (blank) {
        resetParity();
        out += blank[0];
        i += blank[0].length;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Preserve inline code spans verbatim
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const end = findInlineCodeEnd(text, i + ticks, ticks);
      if (end !== -1) {
        out += text.slice(i, end + ticks);
        i = end + ticks;
      } else {
        out += text.slice(i, i + ticks);
        i += ticks;
      }
      continue;
    }

    // Preserve display math $$...$$ verbatim
    if (ch === '$' && text[i + 1] === '$' && !isEscapedAt(text, i)) {
      const end = findUnescapedDelimiter(text, i + 2, '$$', true);
      if (end !== -1) {
        out += text.slice(i, end + 2);
        i = end + 2;
      } else {
        out += text.slice(i);
        break;
      }
      continue;
    }

    // Preserve inline math $...$ verbatim
    if (ch === '$' && !isEscapedAt(text, i)) {
      const end = findUnescapedDelimiter(text, i + 1, '$', false);
      if (end !== -1 && text[end + 1] !== '$') {
        const inner = text.slice(i + 1, end);
        if (inner.trim().length > 0) {
          out += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    // Fix CJK-adjacent emphasis/strong delimiter runs (`*`, `**`, `***`)
    if (ch === '*' && !isEscapedAt(text, i)) {
      let run = 0;
      while (i + run < text.length && text[i + run] === '*') run++;
      if (run <= 3) {
        const before = i > 0 ? text[i - 1] : '';
        const after = i + run < text.length ? text[i + run] : '';
        const afterIsSpace = !after || SPACE_RE.test(after);
        const beforeIsSpace = !before || SPACE_RE.test(before);
        const stars = '*'.repeat(run);

        if (openDepth[run] > 0 && !beforeIsSpace) {
          if (needsCloseFix(before, after)) {
            out += `${stars} ${sentinel}`;
            changed = true;
          } else {
            out += stars;
          }
          openDepth[run] -= 1;
        } else if (!afterIsSpace) {
          if (needsOpenFix(before, after)) {
            out += `${sentinel} ${stars}`;
            changed = true;
          } else {
            out += stars;
          }
          openDepth[run] += 1;
        } else {
          out += stars;
        }
        i += run;
        continue;
      }
      out += '*'.repeat(run);
      i += run;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { text: out, changed };
}

/**
 * Works around CommonMark's strict emphasis flanking rules for CJK text (e.g. `**第 1 项：**删掉`,
 * `这是**（注）**说明`) by inserting reversible PUA sentinel spaces ONLY during parsing.
 * Pair with `createStripCjkSentinelPlugin` so ZERO invisible characters remain in rendered DOM
 * (copy-paste, Ctrl+F, and highlight anchors stay 100% verbatim).
 */
export function prepareCjkMarkdown(source: string): { text: string; sentinel: string | null } {
  if (!source.includes('*')) return { text: source, sentinel: null };

  const sentinel = pickSentinel(source);
  const lines = source.split(/(\r?\n)/);
  const segments: Array<{ kind: 'code' | 'plain'; text: string }> = [];
  let fence: { char: string; count: number; quoteDepth: number } | null = null;
  let plain = '';

  const flushPlain = () => {
    if (plain) {
      segments.push({ kind: 'plain', text: plain });
      plain = '';
    }
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? '';
    const eol = lines[i + 1] ?? '';
    const quoteMatch = /^(?: {0,3}> ?)+/.exec(line);
    const quotePrefix = quoteMatch?.[0] ?? '';
    const quoteDepth = quotePrefix ? (quotePrefix.match(/>/g)?.length ?? 0) : 0;
    const afterQuote = line.slice(quotePrefix.length);

    if (fence && quoteDepth < fence.quoteDepth) fence = null;

    if (fence) {
      const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(afterQuote);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.count) {
        fence = null;
      }
      segments.push({ kind: 'code', text: line + eol });
      continue;
    }

    const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(afterQuote);
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      flushPlain();
      fence = { char: openMatch[1][0], count: openMatch[1].length, quoteDepth };
      segments.push({ kind: 'code', text: line + eol });
      continue;
    }

    plain += line + eol;
  }
  flushPlain();

  let anyChanged = false;
  const output = segments.map((seg) => {
    if (seg.kind === 'code') return seg.text;
    const res = transformPlainSegment(seg.text, sentinel);
    if (res.changed) anyChanged = true;
    return res.text;
  }).join('');

  return anyChanged ? { text: output, sentinel } : { text: source, sentinel: null };
}

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

function stripSentinelTree(node: MdastNode, sentinel: string): void {
  if (!node.children || node.type === 'code' || node.type === 'inlineCode' || node.type === 'math' || node.type === 'inlineMath') {
    return;
  }
  const openToken = `${sentinel} `;
  const closeToken = ` ${sentinel}`;
  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i];
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes(sentinel)) {
      child.value = child.value.replaceAll(openToken, '').replaceAll(closeToken, '').replaceAll(sentinel, '');
      if (!child.value) {
        node.children.splice(i, 1);
      }
    } else {
      stripSentinelTree(child, sentinel);
    }
  }
}

export function createStripCjkSentinelPlugin(sentinel: string) {
  return function stripCjkSentinel() {
    return (tree: MdastNode) => {
      stripSentinelTree(tree, sentinel);
    };
  };
}
