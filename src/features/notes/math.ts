/**
 * Adapt TeX math delimiters (`\[...\]` and `\(...\)`) into remark-math `$$` syntax
 * before Markdown consumes backslashes. Preserves fenced code blocks, inline code spans,
 * existing `$...$` / `$$...$$` math, escaped backslashes, list/blockquote indentation,
 * and incomplete streaming delimiters.
 */
export function mathMarkdown(source: string): string {
  if (!source.includes('\\')) return source;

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

    if (fence && quoteDepth < fence.quoteDepth) {
      fence = null;
    }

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

  return segments.map((seg) => (seg.kind === 'code' ? seg.text : convertPlain(seg.text))).join('');
}

function isBlankLineBetween(text: string, from: number, to: number): boolean {
  return /\r?\n[ \t]*(?:>[ \t]*)*\r?\n/.test(text.slice(from, to));
}

function findInlineCodeEnd(text: string, start: number, tickCount: number): number {
  let j = start;
  while (j < text.length) {
    if (text[j] === '\n' && isBlankLineBetween(text, Math.max(0, j - 1), Math.min(text.length, j + 32))) {
      const rest = text.slice(j);
      if (/^\n[ \t]*(?:>[ \t]*)*\r?\n/.test(rest)) return -1;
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
      const rest = text.slice(j);
      if (/^\r?\n[ \t]*(?:>[ \t]*)*\r?\n/.test(rest)) return -1;
    }
    if (text[j] === '\\') {
      if (delim.startsWith('\\') && text.startsWith(delim, j)) return j;
      j += 2;
      continue;
    }
    if (text.startsWith(delim, j)) return j;
    j++;
  }
  return -1;
}

function continuationPrefix(beforeOnLine: string): { bq: string; prefix: string; prefixOnly: boolean } {
  const bqMatch = /^((?: {0,3}> ?)*)/.exec(beforeOnLine);
  const bq = bqMatch?.[1] ?? '';
  const rest = beforeOnLine.slice(bq.length);
  if (/^[ \t]*$/.test(rest)) {
    return { bq, prefix: bq + rest, prefixOnly: true };
  }
  const listMatch = /^([ \t]*(?:[-+*]|\d+[.)])[ \t]+)/.exec(rest);
  if (listMatch) {
    return { bq, prefix: bq + ' '.repeat(listMatch[1].length), prefixOnly: false };
  }
  const indentMatch = /^([ \t]*)/.exec(rest);
  return { bq, prefix: bq + (indentMatch?.[1] ?? ''), prefixOnly: false };
}

function stripBlockquoteLines(inner: string, hasBq: boolean): string {
  if (!hasBq) return inner;
  return inner.replace(/^ {0,3}(?:> ?)+/gm, '');
}

function convertPlain(text: string): string {
  let out = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // 1. Inline code span (`...`, ``...``, etc.)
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

    // 2. Existing $$...$$ math (keep untouched)
    if (ch === '$' && text[i + 1] === '$') {
      const end = findUnescapedDelimiter(text, i + 2, '$$', true);
      if (end !== -1) {
        out += text.slice(i, end + 2);
        i = end + 2;
      } else {
        // Unclosed $$ (e.g. streaming): preserve verbatim
        out += text.slice(i);
        break;
      }
      continue;
    }

    // 3. Existing $...$ inline math (keep untouched when closed within paragraph)
    if (ch === '$') {
      const end = findUnescapedDelimiter(text, i + 1, '$', false);
      if (end !== -1 && text[end + 1] !== '$') {
        const inner = text.slice(i + 1, end);
        // Only treat as existing dollar math if it does not look like prose between two prices
        if (inner.trim().length > 0 && !inner.includes('\\(') && !inner.includes('\\[')) {
          out += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    // 4. Backslash sequences
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === '\\' || next === '$' || next === '`') {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }

      // Display math: \[ ... \]
      if (next === '[') {
        const end = findUnescapedDelimiter(text, i + 2, '\\]', true);
        if (end === -1) {
          // Incomplete streaming display formula: leave remaining text literal
          out += text.slice(i);
          break;
        }
        const lineStart = text.lastIndexOf('\n', i - 1) + 1;
        const beforeOnLine = text.slice(lineStart, i);
        const { bq, prefix, prefixOnly } = continuationPrefix(beforeOnLine);
        const cleaned = stripBlockquoteLines(text.slice(i + 2, end), bq.length > 0).trim();
        if (!cleaned) {
          out += text.slice(i, end + 2);
          i = end + 2;
          continue;
        }
        const prefixedBody = cleaned
          .split(/\r?\n/)
          .map((l) => (prefix ? prefix + l : l))
          .join('\n');

        let before = '';
        if (prefixOnly) {
          // out already ends with beforeOnLine (which equals prefix)
          before = '';
        } else {
          before = `\n${prefix}`;
        }

        const afterIdx = end + 2;
        const nextChar = text[afterIdx];
        const afterIsEol = nextChar === undefined || nextChar === '\n' || nextChar === '\r';
        const after = afterIsEol ? '' : `\n${prefix}`;

        out += `${before}$$\n${prefixedBody}\n${prefix}$$${after}`;
        i = afterIdx;
        continue;
      }

      // Inline math: \( ... \)
      if (next === '(') {
        const end = findUnescapedDelimiter(text, i + 2, '\\)', false);
        if (end === -1) {
          // Incomplete streaming inline formula or literal \(
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        const lineStart = text.lastIndexOf('\n', i - 1) + 1;
        const hasBq = /^ {0,3}>/.test(text.slice(lineStart, i));
        const cleaned = stripBlockquoteLines(text.slice(i + 2, end), hasBq)
          .replace(/\r?\n/g, ' ')
          .trim();
        if (!cleaned) {
          out += text.slice(i, end + 2);
          i = end + 2;
          continue;
        }
        const padBefore = out.endsWith('$') ? ' ' : '';
        const afterIdx = end + 2;
        const padAfter = text[afterIdx] === '$' ? ' ' : '';
        out += `${padBefore}$$${cleaned}$$${padAfter}`;
        i = afterIdx;
        continue;
      }

      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}
