'use strict';

const { withTimeout } = require('./withTimeout.cjs');

const MAX_SYNC_ANCHORS = 60;
const DEFAULT_ANCHOR_COLOR = '#556B2F';

function sanitizeWebAnchors(rawAnchors) {
  if (!Array.isArray(rawAnchors)) return [];
  const anchors = [];
  const seen = new Set();
  for (const item of rawAnchors) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    const quote = typeof item.quote === 'string' ? item.quote.trim().slice(0, 500) : '';
    if (!id || quote.length < 2 || seen.has(id)) continue;
    seen.add(id);
    anchors.push({
      id,
      quote,
      textPrefix: typeof item.textPrefix === 'string' ? item.textPrefix.slice(0, 64) : '',
      textSuffix: typeof item.textSuffix === 'string' ? item.textSuffix.slice(0, 64) : '',
      color: typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : DEFAULT_ANCHOR_COLOR,
    });
    if (anchors.length >= MAX_SYNC_ANCHORS) break;
  }
  return anchors;
}

/**
 * Zero-host-DOM-mutation anchor visualization in the page's main frame:
 * - Locates each quote Range (with textPrefix/textSuffix), sorts by DOM reading order, assigns 1..N.
 * - Registers lightweight highlights via CSS Custom Highlight API (`CSS.highlights`).
 * - Renders superscript numbered badges inside an isolated Shadow DOM fixed overlay (never edits host nodes).
 * Returns `{ orderMap: { [anchorId]: number } }`.
 */
async function syncAnchorsInFrame(frame, anchors) {
  if (!frame || typeof frame.executeJavaScript !== 'function' || !anchors.length) return { orderMap: {} };
  const script = `(() => {
    const anchors = ${JSON.stringify(anchors)};
    const HOST_ID = '__q_anchor_overlay_host';
    try {
      const prev = window.__qAnchorState;
      if (prev) {
        if (window.CSS && CSS.highlights && Array.isArray(prev.highlightNames)) {
          for (const name of prev.highlightNames) {
            try { CSS.highlights.delete(name); } catch {}
          }
        }
        if (typeof prev.cleanup === 'function') {
          try { prev.cleanup(); } catch {}
        }
      }
      window.__qAnchorState = null;
      window.__qAnchorPulseByRange = null;
      window.__qAnchorPulseById = null;
      try { if (window.__qAnchorStyleSheet) window.__qAnchorStyleSheet.replaceSync(''); } catch {}
      const prevHost = document.getElementById(HOST_ID);
      if (prevHost) prevHost.remove();
    } catch {}

    if (!Array.isArray(anchors) || anchors.length === 0 || !document.body) {
      return { orderMap: {} };
    }

    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => {
          const p = n.parentElement;
          if (!p) return NodeFilter.FILTER_REJECT;
          const tag = p.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
          if (p.closest && p.closest('#' + HOST_ID)) return NodeFilter.FILTER_REJECT;
          return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      });
      const nodes = [];
      let full = '';
      let node;
      while ((node = walker.nextNode()) && full.length < 350000) {
        const val = node.nodeValue || '';
        nodes.push({ node, start: full.length, end: full.length + val.length });
        full += val;
      }

      const rangeAt = (startIdx, len) => {
        const endIdx = startIdx + len;
        let sNode = null, sOff = 0, eNode = null, eOff = 0;
        for (const item of nodes) {
          if (!sNode && startIdx >= item.start && startIdx < item.end) {
            sNode = item.node;
            sOff = startIdx - item.start;
          }
          if (endIdx > item.start && endIdx <= item.end) {
            eNode = item.node;
            eOff = endIdx - item.start;
            break;
          }
        }
        if (!sNode || !eNode) return null;
        const range = document.createRange();
        range.setStart(sNode, sOff);
        range.setEnd(eNode, eOff);
        return range;
      };

      const locate = (quote, prefix, suffix) => {
        const tryFind = (needle, innerOffset, innerLen) => {
          if (!needle) return null;
          const idx = full.indexOf(needle);
          if (idx < 0) return null;
          return rangeAt(idx + innerOffset, innerLen);
        };
        let range = null;
        if (prefix || suffix) {
          range = tryFind(prefix + quote + suffix, prefix.length, quote.length);
        }
        if (!range) range = tryFind(quote, 0, quote.length);
        if (!range && quote.length > 36) range = tryFind(quote.slice(0, 36), 0, 36);
        if (!range && quote.length > 18) range = tryFind(quote.slice(0, 18), 0, 18);
        return range;
      };

      const matched = [];
      for (const a of anchors) {
        const range = locate(a.quote, a.textPrefix || '', a.textSuffix || '');
        if (range) matched.push({ id: a.id, quote: a.quote, color: a.color, range });
      }
      if (!matched.length) return { orderMap: {} };

      matched.sort((a, b) => {
        const ac = a.range.startContainer;
        const bc = b.range.startContainer;
        if (ac === bc) return a.range.startOffset - b.range.startOffset;
        const pos = ac.compareDocumentPosition(bc);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return 0;
      });

      const orderMap = {};
      const highlightNames = [];
      const hexToRgba = (hex, alpha) => {
        const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
        if (!m) return 'rgba(85, 107, 47, ' + alpha + ')';
        const n = parseInt(m[1], 16);
        return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
      };

      let cssText = '';
      const supportsHighlightApi = Boolean(window.CSS && typeof Highlight === 'function' && CSS.highlights);
      for (let i = 0; i < matched.length; i++) {
        const item = matched[i];
        const num = i + 1;
        orderMap[item.id] = num;
        if (!supportsHighlightApi) continue;
        const name = 'q-anchor-' + num;
        try {
          CSS.highlights.set(name, new Highlight(item.range));
          highlightNames.push(name);
          cssText += '::highlight(' + name + ') { background-color: ' + hexToRgba(item.color, 0.28) + '; color: inherit; text-decoration: underline; text-decoration-color: ' + hexToRgba(item.color, 0.75) + '; text-decoration-thickness: 2px; } ';
        } catch {}
      }

      if (cssText) {
        try {
          if (!window.__qAnchorStyleSheet) {
            window.__qAnchorStyleSheet = new CSSStyleSheet();
            document.adoptedStyleSheets = document.adoptedStyleSheets.concat([window.__qAnchorStyleSheet]);
          }
          window.__qAnchorStyleSheet.replaceSync(cssText);
        } catch {
          try {
            let styleEl = document.getElementById('__q_anchor_highlight_style');
            if (!styleEl) {
              styleEl = document.createElement('style');
              styleEl.id = '__q_anchor_highlight_style';
              (document.head || document.documentElement).appendChild(styleEl);
            }
            styleEl.textContent = cssText;
          } catch {}
        }
      }

      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483645;';
      const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
      const badgeStyle = document.createElement('style');
      badgeStyle.textContent = [
        '.q-anchor-badge {',
        '  position: absolute;',
        '  display: inline-flex; align-items: center; justify-content: center;',
        '  min-width: 15px; height: 15px; padding: 0 4px;',
        '  border-radius: 999px;',
        '  background: #556B2F; color: #ffffff;',
        '  font: 700 10px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;',
        '  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);',
        '  pointer-events: none; user-select: none; white-space: nowrap;',
        '  transform: translateY(-50%);',
        '  transition: opacity 0.12s ease;',
        '}',
        '.q-anchor-badge[data-offscreen="true"] { display: none; }',
        '.q-anchor-badge.is-pulse { animation: qAnchorPulse 1.3s ease-out 1; }',
        '@keyframes qAnchorPulse {',
        '  0% { transform: translateY(-50%) scale(1); box-shadow: 0 0 0 0 rgba(250, 204, 21, 0.9); }',
        '  35% { transform: translateY(-50%) scale(1.5); box-shadow: 0 0 0 8px rgba(250, 204, 21, 0.35); }',
        '  100% { transform: translateY(-50%) scale(1); box-shadow: 0 0 0 0 rgba(250, 204, 21, 0); }',
        '}',
      ].join(' ');
      shadow.appendChild(badgeStyle);

      const placed = matched.map((item, idx) => {
        const badge = document.createElement('span');
        badge.className = 'q-anchor-badge';
        badge.textContent = String(idx + 1);
        badge.setAttribute('data-anchor-id', item.id);
        badge.setAttribute('data-anchor-num', String(idx + 1));
        shadow.appendChild(badge);
        return { id: item.id, quote: item.quote, range: item.range, badge, pulseTimer: null };
      });
      document.documentElement.appendChild(host);

      const updatePositions = () => {
        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        for (const item of placed) {
          let rect = null;
          try {
            const rects = item.range.getClientRects();
            if (rects && rects.length > 0) rect = rects[rects.length - 1];
            else rect = item.range.getBoundingClientRect();
          } catch {}
          if (!rect || rect.width <= 0 || rect.height <= 0) {
            item.badge.setAttribute('data-offscreen', 'true');
            continue;
          }
          const off = rect.right < -24 || rect.left > vw + 24 || rect.bottom < -24 || rect.top > vh + 24;
          if (off) {
            item.badge.setAttribute('data-offscreen', 'true');
            continue;
          }
          item.badge.removeAttribute('data-offscreen');
          const left = Math.max(2, Math.min(Math.max(2, vw - 20), Math.round(rect.right) + 1));
          const top = Math.max(10, Math.min(Math.max(10, vh - 4), Math.round(rect.top)));
          item.badge.style.left = left + 'px';
          item.badge.style.top = top + 'px';
        }
      };

      let rafId = 0;
      const scheduleUpdate = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          updatePositions();
        });
      };
      const onScroll = () => scheduleUpdate();
      const onResize = () => scheduleUpdate();
      window.addEventListener('scroll', onScroll, { passive: true, capture: true });
      window.addEventListener('resize', onResize, { passive: true });
      updatePositions();

      const pulseById = (id) => {
        const hit = placed.find((item) => item.id === id);
        if (!hit) return false;
        updatePositions();
        const badge = hit.badge;
        if (badge.getAttribute('data-offscreen') === 'true') return true;
        badge.classList.remove('is-pulse');
        try { void badge.offsetWidth; } catch {}
        badge.classList.add('is-pulse');
        if (hit.pulseTimer) clearTimeout(hit.pulseTimer);
        hit.pulseTimer = setTimeout(() => {
          try { badge.classList.remove('is-pulse'); } catch {}
        }, 1400);
        return true;
      };

      const pulseByRange = (range, quote) => {
        if (!range) return false;
        const normQuote = String(quote || '').replace(/\\s+/g, ' ').trim();
        let hit = null;
        for (const item of placed) {
          try {
            if (item.range.compareBoundaryPoints(Range.START_TO_START, range) === 0
              && item.range.compareBoundaryPoints(Range.END_TO_END, range) === 0) {
              hit = item;
              break;
            }
          } catch {}
        }
        if (!hit && normQuote) {
          const headNorm = normQuote.slice(0, 24);
          for (const item of placed) {
            const pq = item.quote.replace(/\\s+/g, ' ').trim();
            if (pq === normQuote || (normQuote.length >= 6 && (pq.indexOf(headNorm) === 0 || headNorm.indexOf(pq.slice(0, 24)) === 0))) {
              hit = item;
              break;
            }
          }
        }
        return hit ? pulseById(hit.id) : false;
      };

      const cleanup = () => {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
        if (rafId) {
          try { window.cancelAnimationFrame(rafId); } catch {}
          rafId = 0;
        }
        for (const item of placed) {
          if (item.pulseTimer) clearTimeout(item.pulseTimer);
        }
      };

      window.__qAnchorState = { orderMap, highlightNames, cleanup };
      window.__qAnchorPulseByRange = pulseByRange;
      window.__qAnchorPulseById = pulseById;
      return { orderMap };
    } catch {
      return { orderMap: {} };
    }
  })()`;
  try {
    const res = await withTimeout(frame.executeJavaScript(script), 900, null);
    return res && res.orderMap ? { orderMap: res.orderMap } : { orderMap: {} };
  } catch {
    return { orderMap: {} };
  }
}

module.exports = { sanitizeWebAnchors, syncAnchorsInFrame };
