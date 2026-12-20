import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { mathMarkdown } from '../src/features/notes/math.ts';
import { createStripCjkSentinelPlugin, prepareCjkMarkdown } from '../src/features/notes/cjkMarkdown.ts';

function renderMathHtml(source: string): string {
  const mathText = mathMarkdown(source);
  const prepared = prepareCjkMarkdown(mathText);
  const plugins = prepared.sentinel
    ? [remarkGfm, remarkMath, createStripCjkSentinelPlugin(prepared.sentinel)]
    : [remarkGfm, remarkMath];
  return renderToStaticMarkup(
    React.createElement(Markdown, {
      skipHtml: true,
      remarkPlugins: plugins,
      rehypePlugins: [[rehypeKatex, { trust: false, strict: 'ignore' }]],
    }, prepared.text),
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

test('renders CJK bold and italic around punctuation, lists, headings, and inline math without leaking asterisks or sentinels', () => {
  const source = [
    '- **第 $1$ 列的项：**删掉第一行、第一列，剩下的是下三角矩阵。',
    '- **第 $s$ 列的项：**删掉第一行、最后一列。',
    '',
    '## **标题一：**首行展开',
    '先看**注意：**再看**结论**。',
    '**（a）**前文**（b）**后文。',
    '这是**（关键步骤）**推导，且*注：*这里也应为斜体。',
    '**注意：**这里有 `**code**` 和 $a**b$，然后**结论：**完成。',
  ].join('\n');

  const html = renderMathHtml(source);
  const visible = html.replace(/<span class="katex-mathml">[\s\S]*?<\/span>/g, '');

  assert.equal(visible.includes('\uE000'), false, 'sentinel must be completely stripped from rendered output');
  assert.equal(visible.includes('\u200b'), false, 'must not insert zero-width spaces');
  assert.ok(visible.includes('<strong>第 '), 'first list bold should render');
  assert.ok(visible.includes(' 列的项：</strong>删掉第一行'), 'closing bold after fullwidth colon should render');
  assert.ok(visible.includes('<h2><strong>标题一：</strong>首行展开</h2>'), 'bold inside heading should render');
  assert.ok(visible.includes('先看<strong>注意：</strong>再看<strong>结论</strong>。'), 'multiple bold spans must not cross-pair');
  assert.ok(visible.includes('<strong>（a）</strong>前文<strong>（b）</strong>后文。'), 'fullwidth parentheses pairs must render cleanly');
  assert.ok(visible.includes('这是<strong>（关键步骤）</strong>推导'), 'opening bold before fullwidth paren should render');
  assert.ok(visible.includes('<em>注：</em>这里也应为斜体'), 'CJK italic after colon should render');
  assert.ok(visible.includes('<code>**code**</code>'), 'inline code asterisks must stay verbatim');
  assert.ok(visible.includes('<strong>结论：</strong>完成。'), 'second bold after code/math must render');
  // Outside inline code and math, zero raw ** may remain
  const withoutCodeAndMath = visible
    .replace(/<code>[\s\S]*?<\/code>/g, '')
    .replace(/<span class="katex">[\s\S]*?<\/span>/g, '');
  assert.equal(withoutCodeAndMath.includes('**'), false, `unexpected raw ** in: ${withoutCodeAndMath}`);
});
