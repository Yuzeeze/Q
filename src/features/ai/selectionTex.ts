/**
 * Extract plain text from a DOM Selection inside a container, replacing KaTeX
 * formulas with their original TeX `<annotation encoding="application/x-tex">`
 * (following KaTeX's official `contrib/copy-tex` approach).
 */
export function extractSelectionWithTex(selection: Selection | null, container: HTMLElement | null): { text: string; rect: DOMRect } | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !container) return null;
  const rawRange = selection.getRangeAt(0);
  if (!container.contains(rawRange.commonAncestorContainer)) return null;

  const range = rawRange.cloneRange();
  const closestKatex = (node: Node): Element | null => {
    const el = node instanceof Element ? node : node.parentElement;
    return el ? el.closest('.katex') : null;
  };
  const startKatex = closestKatex(range.startContainer);
  if (startKatex && container.contains(startKatex)) range.setStartBefore(startKatex);
  const endKatex = closestKatex(range.endContainer);
  if (endKatex && container.contains(endKatex)) range.setEndAfter(endKatex);

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const fragment = range.cloneContents();
  if (fragment.querySelector('.katex-mathml')) {
    fragment.querySelectorAll('.katex-mathml + .katex-html').forEach((el) => el.remove());
    fragment.querySelectorAll('.katex-mathml').forEach((mathml) => {
      const annotation = mathml.querySelector('annotation[encoding="application/x-tex"], annotation');
      const tex = annotation?.textContent?.trim();
      if (!tex) return;
      const isDisplay = !!mathml.closest('.katex-display');
      const replacement = document.createTextNode(isDisplay ? `\\[${tex}\\]` : `\\(${tex}\\)`);
      mathml.replaceWith(replacement);
    });
  }

  const text = (fragment.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  if (!text) return null;
  return { text, rect };
}
