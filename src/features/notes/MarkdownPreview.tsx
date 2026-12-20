import { memo, useMemo } from 'react';
import Markdown from 'react-markdown';
import { platform, sanitizeExternalUrl } from '../../platform/adapter.ts';
import { mathMarkdown } from './math.ts';
import { createStripCjkSentinelPlugin, prepareCjkMarkdown } from './cjkMarkdown.ts';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';

const mathRemarkPlugins = [remarkGfm, remarkMath];
const plainRemarkPlugins = [remarkGfm];
const defaultStripPlugin = createStripCjkSentinelPlugin('\uE000');
const mathCjkRemarkPlugins = [remarkGfm, remarkMath, defaultStripPlugin];
const plainCjkRemarkPlugins = [remarkGfm, defaultStripPlugin];
const mathRehypePlugins = [[rehypeKatex, { trust: false, strict: 'ignore' }]] as [typeof rehypeKatex, { trust: boolean; strict: string }][];
const plainRehypePlugins: never[] = [];
const allowHttpUrl = (url: string) => sanitizeExternalUrl(url) ?? '';

const MarkdownPreview = memo(function MarkdownPreview({ text, enableMath = true, resolveImageSrc }: {
  text: string; enableMath?: boolean; resolveImageSrc?: (url: string) => string | undefined;
}) {
  const mathRendered = useMemo(() => (enableMath ? mathMarkdown(text) : text), [text, enableMath]);
  const prepared = useMemo(() => prepareCjkMarkdown(mathRendered), [mathRendered]);
  const activeRemarkPlugins = useMemo(() => {
    if (!prepared.sentinel) return enableMath ? mathRemarkPlugins : plainRemarkPlugins;
    if (prepared.sentinel === '\uE000') return enableMath ? mathCjkRemarkPlugins : plainCjkRemarkPlugins;
    const strip = createStripCjkSentinelPlugin(prepared.sentinel);
    return enableMath ? [remarkGfm, remarkMath, strip] : [remarkGfm, strip];
  }, [enableMath, prepared.sentinel]);
  const components = useMemo(() => ({
    img: ({ alt, src }: { alt?: string; src?: string }) => {
      const resolved = src && resolveImageSrc?.(src);
      return resolved ? <img src={resolved} alt={alt ?? ''} loading="lazy" /> : <span>{alt || '图片'}</span>;
    },
    table: ({ children }: { children?: React.ReactNode }) => (
      <div className="markdown-table-scroll"><table>{children}</table></div>
    ),
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const safeHref = href ? sanitizeExternalUrl(href) : null;
      if (!safeHref) return <span>{children}</span>;
      return (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            if (platform.isDesktop) {
              event.preventDefault();
              void platform.openExternal(safeHref);
            }
          }}
        >
          {children}
        </a>
      );
    },
  }), [resolveImageSrc]);

  return <article className="markdown-preview">
    <Markdown
      skipHtml
      remarkPlugins={activeRemarkPlugins}
      rehypePlugins={enableMath ? mathRehypePlugins : plainRehypePlugins}
      urlTransform={allowHttpUrl}
      components={components}
    >{prepared.text}</Markdown>
  </article>;
});

// Keep large, complete paragraphs stable while the last paragraph streams.
// Final answers always pass through the full-document renderer above.
export function StreamingPreview({text}: {text:string}) {
  const split = useMemo(() => {
    if (text.length < 1024) return 0;
    const boundary = text.lastIndexOf('\n\n', text.length - 128);
    if (boundary < 512) return 0;
    const prefix = text.slice(0, boundary);
    if (/^[ ]{0,3}(?:```|~~~)|\$\$|\\\[|\\begin\{/m.test(prefix)) return 0;
    return boundary + 2;
  }, [text]);
  return split ? <><MarkdownPreview text={text.slice(0, split)} /><MarkdownPreview text={text.slice(split)} /></>
    : <MarkdownPreview text={text} />;
}

export default MarkdownPreview;
