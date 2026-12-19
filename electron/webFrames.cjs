'use strict';

function isViewUsable(entry) {
  return Boolean(entry && entry.view && entry.view.webContents && !entry.view.webContents.isDestroyed());
}

function extractEpisodeFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const p = parsed.searchParams.get('p') || parsed.searchParams.get('part');
  if (p && /^[0-9]{1,4}$/.test(p.trim())) return `P${p.trim()}`;
  const ep = parsed.searchParams.get('ep') || parsed.searchParams.get('episode');
  if (ep && /^[a-zA-Z0-9_-]{1,24}$/.test(ep.trim())) {
    return /^[0-9]+$/.test(ep.trim()) ? `EP${ep.trim()}` : ep.trim().toUpperCase();
  }
  const idx = parsed.searchParams.get('index');
  if (idx && /^[0-9]{1,4}$/.test(idx.trim()) && parsed.searchParams.has('list')) {
    return `P${idx.trim()}`;
  }
  const pathEp = parsed.pathname.match(/\/(?:ep|episode|part|lecture|week|weeks)[/_-]?([0-9]{1,4})(?:\/|$)/i);
  if (pathEp) return `P${pathEp[1]}`;
  return null;
}
function frameKeyOf(frame) {
  return `${frame.processId}:${frame.routingId}`;
}

function getLiveFrames(wc) {
  if (!wc || wc.isDestroyed()) return [];
  const main = wc.mainFrame;
  if (!main) return [];
  const list = Array.isArray(main.framesInSubtree) && main.framesInSubtree.length > 0
    ? main.framesInSubtree
    : [main];
  return list.filter((f) => {
    try {
      if (!f || f.detached) return false;
      const u = f.url || '';
      if (!u || u === 'about:blank' || u.startsWith('javascript:')) return f === main;
      return true;
    } catch {
      return false;
    }
  });
}

module.exports = { frameKeyOf, getLiveFrames, isViewUsable, extractEpisodeFromUrl };
