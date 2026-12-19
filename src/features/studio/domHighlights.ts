export interface InlineHighlightSpec {
  id: string;
  color: string;
  quote: string;
  preview?: string;
}

const ANCHOR_BADGE_STYLE_ID = 'q-studio-anchor-badge-style';

const ANCHOR_BADGE_CSS = `
mark.studio-mark[data-anchor-num]::after,
.katex.studio-mark-katex[data-anchor-num]::after {
  content: attr(data-anchor-num);
  display: inline-block;
  margin-left: 2px;
  padding: 0 3.5px;
  min-width: 13px;
  height: 13px;
  line-height: 13px;
  border-radius: 999px;
  background: #556B2F;
  color: #ffffff;
  font-size: 9px;
  font-weight: 700;
  font-style: normal;
  text-align: center;
  vertical-align: super;
  letter-spacing: 0;
  pointer-events: none;
  user-select: none;
}
.katex.studio-mark-katex[data-anchor-num]::after {
  margin-left: 1px;
}
`;

function ensureAnchorBadgeStyle() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(ANCHOR_BADGE_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = ANCHOR_BADGE_STYLE_ID;
  style.textContent = ANCHOR_BADGE_CSS;
  document.head.appendChild(style);
}

function unwrapExistingMarks(container: HTMLElement) {
  const existing = Array.from(container.querySelectorAll('mark.studio-mark'));
  for (const mark of existing) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  const katexMarked = Array.from(container.querySelectorAll<HTMLElement>('.katex[data-card-id], .katex.studio-mark-katex'));
  for (const el of katexMarked) {
    el.removeAttribute('data-card-id');
    el.removeAttribute('data-preview');
    el.removeAttribute('data-anchor-num');
    el.classList.remove('studio-mark-katex');
    el.style.removeProperty('--mark-color');
  }
}

function assignDocumentAnchorOrder(container: HTMLElement): Record<string, number> {
  const mounted = Array.from(container.querySelectorAll<HTMLElement>('[data-card-id]'));
  mounted.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });
  const orderMap: Record<string, number> = {};
  let nextNumber = 1;
  for (const el of mounted) {
    const cardId = el.dataset.cardId;
    if (!cardId) continue;
    let num = orderMap[cardId];
    if (!num) {
      num = nextNumber++;
      orderMap[cardId] = num;
    }
    el.dataset.anchorNum = String(num);
  }
  return orderMap;
}

function cleanTexQuery(raw: string): string {
  return raw
    .replace(/^\\\[|\\\]$/g, '')
    .replace(/^\\\(|\\\)$/g, '')
    .replace(/^\$\$|\$\$$/g, '')
    .replace(/^\$|\$$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Apply non-destructive colored inline highlights inside rendered Markdown / QA answer DOM.
 * Supports both normal prose text nodes and rendered KaTeX formulas via `<annotation>`.
 * Returns a map of cardId -> 1-based document reading-order anchor number.
 */
export function applyDomHighlights(container: HTMLElement | null, specs: InlineHighlightSpec[]): Record<string, number> {
  if (!container) return {};
  unwrapExistingMarks(container);
  if (!specs.length) return {};
  ensureAnchorBadgeStyle();

  for (const spec of specs) {
    const rawQuote = spec.quote.trim();
    if (!rawQuote) continue;
    const preview = (spec.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 220);

    // 1. Try matching rendered KaTeX formula annotation first if quote contains TeX
    const texCandidate = cleanTexQuery(rawQuote);
    if (texCandidate) {
      const katexNodes = Array.from(container.querySelectorAll<HTMLElement>('.katex'));
      const matchedKatex = katexNodes.find((el) => {
        if (el.hasAttribute('data-card-id')) return false;
        const ann = el.querySelector('annotation')?.textContent?.replace(/\s+/g, ' ').trim();
        return ann && (ann === texCandidate || texCandidate.includes(ann));
      });
      if (matchedKatex) {
        matchedKatex.setAttribute('data-card-id', spec.id);
        if (preview) matchedKatex.setAttribute('data-preview', preview);
        matchedKatex.classList.add('studio-mark-katex');
        matchedKatex.style.setProperty('--mark-color', spec.color);
        if (rawQuote.startsWith('\\(') || rawQuote.startsWith('\\[') || rawQuote.startsWith('$')) {
          continue;
        }
      }
    }

    // 2. Match plain prose inside visible text nodes (skipping KaTeX MathML / code if already marked)
    const needle = rawQuote.replace(/\s+/g, ' ').trim();
    if (needle.length < 2) continue;

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest('.katex-mathml, .studio-mark, script, style')) return NodeFilter.FILTER_REJECT;
        if (!node.textContent?.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      textNodes.push(current as Text);
      current = walker.nextNode();
    }

    // Fast path: match inside a single text node
    let applied = false;
    const shortNeedle = needle.slice(0, 120);
    for (const node of textNodes) {
      const content = node.textContent ?? '';
      const idx = content.indexOf(shortNeedle);
      if (idx === -1) continue;
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, Math.min(content.length, idx + shortNeedle.length));
      const mark = document.createElement('mark');
      mark.className = 'studio-mark';
      mark.dataset.cardId = spec.id;
      if (preview) mark.dataset.preview = preview;
      mark.style.setProperty('--mark-color', spec.color);
      try {
        range.surroundContents(mark);
        applied = true;
        break;
      } catch {
        // Ignore partial range exceptions
      }
    }

    // Fallback: match shorter prefix (first 36 chars) if selection spanned inline formatting tags
    if (!applied && needle.length > 10) {
      const prefix = needle.slice(0, 36);
      for (const node of textNodes) {
        const content = node.textContent ?? '';
        const idx = content.indexOf(prefix);
        if (idx === -1) continue;
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, Math.min(content.length, idx + prefix.length));
        const mark = document.createElement('mark');
        mark.className = 'studio-mark';
        mark.dataset.cardId = spec.id;
        if (preview) mark.dataset.preview = preview;
        mark.style.setProperty('--mark-color', spec.color);
        try {
          range.surroundContents(mark);
          break;
        } catch {
          // Ignore
        }
      }
    }
  }

  return assignDocumentAnchorOrder(container);
}

export function findMarkedCard(target: EventTarget | null): { cardId: string; preview?: string } | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest<HTMLElement>('[data-card-id]');
  if (!el?.dataset.cardId) return null;
  return { cardId: el.dataset.cardId, preview: el.dataset.preview };
}
