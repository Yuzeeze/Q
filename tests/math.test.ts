import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { mathMarkdown } from '../src/features/notes/math.ts';

function renderMathHtml(source: string): string {
  return renderToStaticMarkup(
    React.createElement(Markdown, {
      skipHtml: true,
      remarkPlugins: [remarkGfm, remarkMath],
      rehypePlugins: [[rehypeKatex, { trust: false, strict: 'ignore' }]],
    }, mathMarkdown(source)),
  );
}

const screenshotRepro = `图片中只给出了矩阵 \\(A\\)。
\\[
A=\\begin{pmatrix}
0&1&0&0\\\\
0&0&1&0\\\\
0&0&0&1\\\\
1&0&0&0
\\end{pmatrix}
\\]
设 \\(x=(x_1,x_2,x_3,x_4)^{\\mathsf T}\\)，则
\\[Ax=\\begin{pmatrix}x_2\\\\x_3\\\\x_4\\\\x_1\\end{pmatrix}.\\]
\\[\\boxed{A^4=I}.\\]`;

test('renders screenshot reproduction TeX delimiters into KaTeX without errors', () => {
  const html = renderMathHtml(screenshotRepro);
  const displayCount = (html.match(/class="katex-display"/g) ?? []).length;
  const katexCount = (html.match(/class="katex"/g) ?? []).length;
  assert.equal(displayCount, 3, 'should render 3 display formulas (4x4 matrix, Ax column vector, boxed A^4=I)');
  assert.equal(katexCount, 5, 'should render 2 inline formulas + 3 display formulas');
  assert.equal(html.includes('katex-error'), false, 'should not contain KaTeX parse errors');
  assert.equal(html.includes('\\begin{pmatrix}'), true, 'KaTeX annotation should preserve original TeX');
  assert.equal(html.includes('boxed'), true, 'should render boxed formula');
  // Visible HTML outside <annotation> should not leak raw \[ or \(
  const withoutMathml = html.replace(/<span class="katex-mathml">[\s\S]*?<\/span>/g, '');
  assert.equal(withoutMathml.includes('\\['), false);
  assert.equal(withoutMathml.includes('\\('), false);
  assert.equal(withoutMathml.includes('\\begin'), false);
});

test('preserves fenced code blocks, tilde fences, inline code and escaped backslashes literally', () => {
  const source = [
    '行内代码 `\\(x+1\\)` 与双反引号 `` `\\[A=I\\]` `` 不转换。',
    '单行三反引号行内代码 ```\\(y\\)``` 也不应开启围栏。',
    '真实公式 \\(z=2\\)。',
    '转义反斜杠 \\\\(literal\\\\) 和 \\\\[literal\\\\]。',
    '```tex',
    '\\[',
    'A = \\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}',
    '\\]',
    '```',
    '~~~markdown',
    '\\(not_math\\)',
    '~~~',
    '结尾公式 \\(w=3\\)。',
  ].join('\n');

  const html = renderMathHtml(source);
  const katexCount = (html.match(/class="katex"/g) ?? []).length;
  assert.equal(katexCount, 2, 'only z=2 and w=3 should render as KaTeX');
  assert.equal(html.includes('katex-error'), false);
  assert.ok(html.includes('<code>\\(x+1\\)</code>'));
  assert.ok(html.includes('<code>`\\[A=I\\]`</code>'));
  assert.ok(html.includes('<code>\\(y\\)</code>'));
  assert.ok(html.includes('\\(not_math\\)'));
  assert.ok(html.includes('A = \\begin{pmatrix}'));
});

test('preserves nested list structure, blockquotes, existing dollar math and currency', () => {
  const source = [
    '1. 第一步，已知价格 $5，设 \\(A^2 = I\\)：',
    '   \\[',
    '   A = \\begin{pmatrix} 0 & 1 \\\\ 1 & 0 \\end{pmatrix}',
    '   \\]',
    '2. 第二步，已有美元公式 $x^2 + y^2 = 1$ 与相邻公式 \\(a\\)\\(b\\)。',
    '',
    '> 引用中的多行公式：',
    '> \\[',
    '> \\det(A) = -1',
    '> \\]',
    '> 以及行内 \\(\\operatorname{tr}(A)=0\\)。',
    '',
    '$$',
    '\\begin{aligned}',
    'u &= 1 \\\\[4pt]',
    'v &= 2',
    '\\end{aligned}',
    '$$',
  ].join('\n');

  const html = renderMathHtml(source);
  assert.equal((html.match(/<ol>/g) ?? []).length, 1, 'ordered list should remain intact');
  assert.equal((html.match(/<blockquote>/g) ?? []).length, 1, 'blockquote should remain intact');
  assert.equal(html.includes('katex-error'), false, 'should have zero KaTeX errors');
  assert.equal((html.match(/class="katex-display"/g) ?? []).length, 3, 'list display + quote display + existing $$');
  assert.ok(html.includes('$5'), 'currency sign should remain visible');
});

test('handles streaming partial delimiters, empty delimiters and long content gracefully', () => {
  for (const partial of [
    '正在推导 \\(x_1 +',
    '矩阵如下：\n\\[\nA = \\begin{pmatrix} 0 & 1',
    '空定界符 \\(\\) 和 \\[\\] 不破坏下文 \\(x\\)',
    '跨段未闭合 \\(abc\n\n新段落 \\(y=1\\)',
  ]) {
    const html = renderMathHtml(partial);
    assert.equal(html.includes('katex-error'), false, 'partial should not crash or emit katex-error: ' + partial);
  }
  const crossParaHtml = renderMathHtml('跨段未闭合 \\(abc\n\n新段落 \\(y=1\\)');
  assert.equal((crossParaHtml.match(/class="katex"/g) ?? []).length, 1, 'unclosed \\( should not swallow next paragraph');

  // Performance sanity check on long document
  const longDoc = Array.from({ length: 200 }, (_, i) => `第 ${i} 步：\\(x_${i} = ${i}\\)，\\[a_${i} = \\frac{1}{${i + 1}}\\]`).join('\n');
  const start = performance.now();
  const transformed = mathMarkdown(longDoc);
  const elapsed = performance.now() - start;
  assert.ok(transformed.includes('$$x_199 = 199$$'));
  assert.ok(elapsed < 200, `mathMarkdown should stay fast (took ${elapsed.toFixed(1)}ms)`);
});
