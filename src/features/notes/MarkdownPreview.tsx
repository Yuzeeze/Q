import { memo, useMemo } from 'react';
import Markdown from 'react-markdown';
import { mathMarkdown } from './math.ts';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';

const mathRemarkPlugins = [remarkGfm, remarkMath];
const plainRemarkPlugins = [remarkGfm];
const mathRehypePlugins = [[rehypeKatex, { trust: false, strict: 'ignore' }]] as [typeof rehypeKatex, { trust: boolean; strict: string }][];
const plainRehypePlugins: never[] = [];
const allowHttpUrl = (url: string) => /^https?:\/\//iu.test(url) ? url : '';

const MarkdownPreview = memo(function MarkdownPreview({ text, enableMath = true, resolveImageSrc }: {
  text: string; enableMath?: boolean; resolveImageSrc?: (url: string) => string | undefined;
}) {
  const rendered = useMemo(() => (enableMath ? mathMarkdown(text) : text), [text, enableMath]);
  const components = useMemo(() => ({
    img: ({ alt, src }: { alt?: string; src?: string }) => {
      const resolved = src && resolveImageSrc?.(src);
      return resolved ? <img src={resolved} alt={alt ?? ''} loading="lazy" /> : <span>{alt || '图片'}</span>;
    },
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) =>
      href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  }), [resolveImageSrc]);

  return <article className="markdown-preview">
    <Markdown
      skipHtml
      remarkPlugins={enableMath ? mathRemarkPlugins : plainRemarkPlugins}
      rehypePlugins={enableMath ? mathRehypePlugins : plainRehypePlugins}
      urlTransform={allowHttpUrl}
      components={components}
    >{rendered}</Markdown>
  </article>;
});

export default MarkdownPreview;
