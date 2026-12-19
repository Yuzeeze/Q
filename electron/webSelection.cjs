'use strict';

const { withTimeout } = require('./withTimeout.cjs');
const { extractEpisodeFromUrl, getLiveFrames, isViewUsable } = require('./webFrames.cjs');

function normalizeNormRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const values = ['x', 'y', 'w', 'h'].map((key) => (typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? raw[key] : null));
  if (values.some((value) => value === null)) return null;
  const [x, y, w, h] = values;
  if (w <= 0 || h <= 0) return null;
  const clamp01 = (value) => Math.min(1, Math.max(0, value));
  return { x: clamp01(x), y: clamp01(y), w: clamp01(w), h: clamp01(h) };
}

async function locateTextInPage(entry, target) {
  if (!isViewUsable(entry) || !target) return false;
  const quote = typeof target.quote === 'string' ? target.quote.trim().slice(0, 500) : '';
  const prefix = typeof target.textPrefix === 'string' ? target.textPrefix.slice(0, 60) : '';
  const suffix = typeof target.textSuffix === 'string' ? target.textSuffix.slice(0, 60) : '';
  const scrollY = typeof target.scrollY === 'number' && Number.isFinite(target.scrollY) ? target.scrollY : null;
  const normRect = normalizeNormRect(target.rect);
  try {
    const res = await withTimeout(
      entry.view.webContents.executeJavaScript(`(() => {
        const quote = ${JSON.stringify(quote)};
        const prefix = ${JSON.stringify(prefix)};
        const suffix = ${JSON.stringify(suffix)};
        const fallbackY = ${JSON.stringify(scrollY)};
        const normRect = ${JSON.stringify(normRect)};

        const flashRects = (rects) => {
          try {
            const prev = document.getElementById('__q_locate_overlay');
            if (prev) prev.remove();
            const host = document.createElement('div');
            host.id = '__q_locate_overlay';
            host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;transition:opacity 0.45s ease;opacity:1;';
            let drawn = 0;
            for (const r of rects) {
              if (r.width <= 0 || r.height <= 0) continue;
              const mark = document.createElement('div');
              mark.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;background:rgba(250,204,21,0.34);border-bottom:2px solid #d97706;border-radius:3px;box-shadow:0 0 0 2px rgba(250,204,21,0.22);';
              host.appendChild(mark);
              drawn += 1;
            }
            if (!drawn) return false;
            document.documentElement.appendChild(host);
            setTimeout(() => { host.style.opacity = '0'; }, 1900);
            setTimeout(() => { host.remove(); }, 2450);
            return true;
          } catch {
            return false;
          }
        };

        const viewportHeight = () => window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
        const isOnScreen = (rect) => Boolean(rect) && rect.height > 0 && rect.bottom > 0 && rect.top < viewportHeight();

        if (quote && quote.length >= 2 && document.body) {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => {
              const p = n.parentElement;
              if (!p) return NodeFilter.FILTER_REJECT;
              const tag = p.tagName;
              if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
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
          const findRange = (needle, innerOffset, innerLen) => {
            const idx = full.indexOf(needle);
            if (idx < 0) return null;
            const startIdx = idx + innerOffset;
            const endIdx = startIdx + innerLen;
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

          let range = null;
          if (prefix || suffix) {
            range = findRange(prefix + quote + suffix, prefix.length, quote.length);
          }
          if (!range) range = findRange(quote, 0, quote.length);
          if (!range && quote.length > 36) range = findRange(quote.slice(0, 36), 0, 36);
          if (range) {
            const targetEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
            if (targetEl && typeof targetEl.scrollIntoView === 'function') {
              targetEl.scrollIntoView({ behavior: 'auto', block: 'center' });
            }
            // Verified against the target state (text actually visible on screen), never against scroll movement
            const onScreen = isOnScreen(range.getBoundingClientRect());
            const flashed = onScreen && flashRects(Array.from(range.getClientRects()).slice(0, 12));
            if (flashed) {
              try {
                if (typeof window.__qAnchorPulseByRange === 'function') {
                  window.__qAnchorPulseByRange(range, quote);
                }
              } catch {}
            }
            return { located: flashed, method: 'text' };
          }
        }

        let atRecordedScroll = false;
        if (typeof fallbackY === 'number' && fallbackY >= 0) {
          window.scrollTo({ top: fallbackY, behavior: 'auto' });
          atRecordedScroll = Math.abs(window.scrollY - fallbackY) <= 2;
        }

        if (normRect) {
          const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
          const vh = viewportHeight();
          const box = { left: normRect.x * vw, top: normRect.y * vh, width: normRect.w * vw, height: normRect.h * vh };
          if (box.width > 0 && box.height > 0 && flashRects([box])) {
            return { located: true, method: 'rect' };
          }
        }

        if (atRecordedScroll) return { located: true, method: 'scrollY' };
        return { located: false };
      })()`),
      600,
      { located: false },
    );
    return Boolean(res && res.located);
  } catch {
    return false;
  }
}

async function applyPendingLocate(entry) {
  if (!isViewUsable(entry) || !entry.pendingLocate) return;
  const loc = entry.pendingLocate;
  entry.pendingLocate = null;
  await locateTextInPage(entry, loc);
}

/**
 * Privacy-preserving read-only selection probe across mainFrame & embedded frames.
 * Reads ONLY `window.getSelection()` (never unselected page body, password inputs, or player control chrome).
 */
async function probeSelectionInFrame(frame) {
  const script = `(() => {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString().replace(/\\u200b/g, '').trim();
    if (text.length < 2) return null;
    const range = sel.getRangeAt(0);
    const anchorEl = range.commonAncestorContainer?.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer?.parentElement;
    if (anchorEl && anchorEl.closest('video, .ytp-chrome-bottom, .bpx-player-control-wrap, .vjs-control-bar')) {
      return null;
    }
    let rect = range.getBoundingClientRect();
    if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects) {
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length > 0) rect = rects[0];
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    let textPrefix = '';
    let textSuffix = '';
    try {
      if (range.startContainer && range.startContainer.nodeType === 3) {
        const sv = range.startContainer.nodeValue || '';
        textPrefix = sv.slice(Math.max(0, range.startOffset - 32), range.startOffset);
      }
      if (range.endContainer && range.endContainer.nodeType === 3) {
        const ev = range.endContainer.nodeValue || '';
        textSuffix = ev.slice(range.endOffset, range.endOffset + 32);
      }
    } catch {}
    let heading = '';
    try {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3'));
      const topY = rect.top;
      for (const h of headings) {
        const hr = h.getBoundingClientRect();
        if (hr.top <= topY + 24) {
          const ht = (h.textContent || '').replace(/\\s+/g, ' ').trim();
          if (ht) heading = ht.slice(0, 140);
        }
      }
    } catch {}
    const scrollY = Math.max(0, Math.round(window.scrollY || document.documentElement?.scrollTop || 0));
    return {
      text: text.slice(0, 3500),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      textPrefix: textPrefix.slice(0, 40),
      textSuffix: textSuffix.slice(0, 40),
      heading,
      scrollY,
    };
  })()`;
  try {
    return await withTimeout(frame.executeJavaScript(script), 500, null);
  } catch {
    return null;
  }
}

async function probeSelection(entry, getBounds) {
  if (!isViewUsable(entry)) return null;
  const wc = entry.view.webContents;
  const frames = getLiveFrames(wc);
  const mainFrame = wc.mainFrame;
  let raw = null;
  let offsetX = 0;
  let offsetY = 0;

  for (const f of frames) {
    const hit = await probeSelectionInFrame(f);
    if (hit && hit.text && hit.rect) {
      raw = hit;
      if (f !== mainFrame && f.url) {
        // Translate child iframe rect to mainFrame viewport coordinates if iframe element matches
        try {
          const off = await withTimeout(
            mainFrame.executeJavaScript(`(() => {
              const targetUrl = ${JSON.stringify(f.url)};
              const fr = Array.from(document.querySelectorAll('iframe')).find((el) => el.src === targetUrl || targetUrl.startsWith(el.src));
              if (!fr) return null;
              const r = fr.getBoundingClientRect();
              return { x: r.left, y: r.top };
            })()`),
            200,
            null,
          );
          if (off) {
            offsetX = off.x || 0;
            offsetY = off.y || 0;
          }
        } catch {}
      }
      break;
    }
  }

  if (!raw || !raw.text || !raw.rect) return null;
  // The view may have resized while the frame was being queried.
  const currentBounds = getBounds();
  const localLeft = raw.rect.left + offsetX;
  const localTop = raw.rect.top + offsetY;
  const clampedLeft = Math.max(0, Math.min(currentBounds.width, localLeft));
  const clampedTop = Math.max(0, Math.min(currentBounds.height, localTop));
  const clampedWidth = Math.max(8, Math.min(currentBounds.width - clampedLeft, raw.rect.width));
  const clampedHeight = Math.max(12, Math.min(currentBounds.height - clampedTop, raw.rect.height));
  const url = wc.getURL() || entry.url;
  const title = wc.getTitle() || entry.title;
  const episode = extractEpisodeFromUrl(url) || entry.episode;
  return {
    key: entry.key,
    url,
    title,
    text: raw.text,
    rect: {
      left: Math.round(currentBounds.x + clampedLeft),
      top: Math.round(currentBounds.y + clampedTop),
      width: Math.round(clampedWidth),
      height: Math.round(clampedHeight),
    },
    textPrefix: raw.textPrefix || undefined,
    textSuffix: raw.textSuffix || undefined,
    heading: raw.heading || undefined,
    scrollY: raw.scrollY,
    episode: episode || undefined,
    episodeTitle: entry.episodeTitle || undefined,
    timestampSec: entry.timestampSec,
    hasVideo: entry.hasVideo,
    mediaCapability: entry.mediaCapability,
  };
}

async function clearSelectionInPage(entry) {
  if (!isViewUsable(entry)) return false;
  entry.hasActiveSelection = false;
  const frames = getLiveFrames(entry.view.webContents);
  await Promise.all(
    frames.map((f) =>
      withTimeout(
        f.executeJavaScript('window.getSelection && window.getSelection().removeAllRanges()').catch(() => null),
        150,
        null,
      ),
    ),
  );
  return true;
}

module.exports = { locateTextInPage, applyPendingLocate, probeSelection, clearSelectionInPage };
