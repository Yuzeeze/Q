import { AppError } from './filesystem.ts';
import {
  MAX_TITLE_LENGTH, MAX_URL_LENGTH, MAX_AUTHOR_LENGTH, MAX_CATEGORY_COUNT, MAX_CATEGORY_LENGTH,
  truncateText, resolveSafeHttpUrl, normalizeIsoDate, collectUniqueStrings,
} from './rssParser.ts';

export interface ClipArticleInput {
  title: string;
  url: string;
  source?: string;
  author?: string;
  publishedAt?: string;
  clippedAt?: string;
  tags?: readonly string[];
  markdown: string;
}

function escapeYamlDoubleQuoted(value: string, maxLength: number): string {
  // Collapse all line breaks (including Unicode line/paragraph separators) and strip C0/C1 controls
  // so untrusted strings can never break out of YAML frontmatter.
  const singleLine = value
    .replace(/[\r\n\u0085\u2028\u2029]+/gu, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
    .trim();
  const bounded = truncateText(singleLine, maxLength);
  const escaped = bounded
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\t', '\\t');
  return `"${escaped}"`;
}

/**
 * Formats a clipped article with strictly escaped YAML frontmatter and Markdown body.
 */
export function clipArticleMarkdown(input: ClipArticleInput): string {
  const safeUrl = resolveSafeHttpUrl(input.url);
  if (!safeUrl) {
    throw new AppError(400, 'invalid_url', '剪藏文章的来源网址必须是有效的 HTTP/HTTPS 地址。');
  }

  const lines: string[] = ['---'];
  lines.push(`title: ${escapeYamlDoubleQuoted(input.title || safeUrl, MAX_TITLE_LENGTH)}`);
  lines.push(`url: ${escapeYamlDoubleQuoted(safeUrl, MAX_URL_LENGTH)}`);

  if (input.source && input.source.trim()) {
    lines.push(`source: ${escapeYamlDoubleQuoted(input.source, MAX_TITLE_LENGTH)}`);
  }
  if (input.author && input.author.trim()) {
    lines.push(`author: ${escapeYamlDoubleQuoted(input.author, MAX_AUTHOR_LENGTH)}`);
  }
  if (input.publishedAt) {
    const normalized = normalizeIsoDate(input.publishedAt) ?? input.publishedAt;
    if (normalized.trim()) {
      lines.push(`published_at: ${escapeYamlDoubleQuoted(normalized, 64)}`);
    }
  }
  if (input.clippedAt) {
    const normalized = normalizeIsoDate(input.clippedAt) ?? input.clippedAt;
    if (normalized.trim()) {
      lines.push(`clipped_at: ${escapeYamlDoubleQuoted(normalized, 64)}`);
    }
  }
  if (input.tags && input.tags.length > 0) {
    const safeTags = collectUniqueStrings(input.tags, MAX_CATEGORY_COUNT, MAX_CATEGORY_LENGTH);
    if (safeTags.length > 0) {
      lines.push('tags:');
      for (const tag of safeTags) {
        lines.push(`  - ${escapeYamlDoubleQuoted(tag, MAX_CATEGORY_LENGTH)}`);
      }
    }
  }

  lines.push('---', '');

  const body = (input.markdown ?? '').replace(/\r\n?/gu, '\n').trim();
  if (body) {
    lines.push(body, '');
  }
  return lines.join('\n');
}
