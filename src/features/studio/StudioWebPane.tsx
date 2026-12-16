import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, Globe, RefreshCw } from 'lucide-react';
import { platform, type StudyWebBounds } from '../../platform/adapter.ts';

export interface WebSessionSnapshot {
  url: string;
  title?: string;
  timestampSec: number | null;
}

function formatTimestamp(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function readStageBounds(el: HTMLElement | null): StudyWebBounds | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.max(0, Math.round(r.width)),
    height: Math.max(0, Math.round(r.height)),
  };
}

export function StudioWebPane({
  viewKey,
  url,
  title,
  layoutKey,
  sessionState,
  occluded,
  onSessionChange,
  onViewportRectChange,
}: {
  viewKey: string;
  url: string;
  title: string;
  /** Changes whenever surrounding StudyStudio layout (sidebar/reader width/maximize) changes so bounds sync immediately */
  layoutKey?: string;
  sessionState?: WebSessionSnapshot;
  /** True ONLY when an actual DOM modal/popover physically overlaps this web viewport (Strategy A fallback). */
  occluded: boolean;
  onSessionChange?: (snapshot: WebSessionSnapshot) => void;
  onViewportRectChange?: (rect: DOMRect | null) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const onSessionRef = useRef(onSessionChange);
  onSessionRef.current = onSessionChange;
  const onRectRef = useRef(onViewportRectChange);
  onRectRef.current = onViewportRectChange;
  const initialSessionRef = useRef(sessionState);
  initialSessionRef.current = sessionState;

  const [currentUrl, setCurrentUrl] = useState(sessionState?.url || url);
  const [pageTitle, setPageTitle] = useState(sessionState?.title || title);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(true);
  const [timestampSec, setTimestampSec] = useState<number | null>(sessionState?.timestampSec ?? null);
  const [loadError, setLoadError] = useState('');
  const [frozenImage, setFrozenImage] = useState<string | null>(null);

  const studyWeb = platform.studyWeb;

  // Attach / detach native WebContentsView lifecycle (keeps instance warm in 2-slot LRU pool on switch)
  useEffect(() => {
    if (!studyWeb) return;
    let active = true;
    setLoadError('');
    setFrozenImage(null);
    const saved = initialSessionRef.current;
    setCurrentUrl(saved?.url || url);
    setPageTitle(saved?.title || title);
    setTimestampSec(saved?.timestampSec ?? null);

    const mountBounds = readStageBounds(stageRef.current) ?? { x: 0, y: 0, width: 0, height: 0 };
    void studyWeb
      .attach({
        key: viewKey,
        url,
        bounds: mountBounds,
        restoreUrl: saved?.url,
        restoreTimeSec: saved?.timestampSec ?? null,
      })
      .then((snap) => {
        if (!active || !snap) return;
        setCurrentUrl(snap.url || url);
        if (snap.title) setPageTitle(snap.title);
        setCanGoBack(Boolean(snap.canGoBack));
        setCanGoForward(Boolean(snap.canGoForward));
        setLoading(Boolean(snap.loading));
        if (snap.timestampSec !== undefined) setTimestampSec(snap.timestampSec ?? null);
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err.message : '无法加载网页视图');
      });

    const offEvent = studyWeb.onEvent((evt) => {
      if (!active) return;
      if (evt.type === 'state' && evt.key === viewKey) {
        if (evt.url) setCurrentUrl(evt.url);
        if (evt.title) setPageTitle(evt.title);
        setCanGoBack(Boolean(evt.canGoBack));
        setCanGoForward(Boolean(evt.canGoForward));
        setLoading(Boolean(evt.loading));
        if (typeof evt.timestampSec === 'number') setTimestampSec(evt.timestampSec);
        onSessionRef.current?.({
          url: evt.url || url,
          title: evt.title || title,
          timestampSec: evt.timestampSec ?? null,
        });
      } else if (evt.type === 'load-error' && evt.key === viewKey) {
        setLoading(false);
        setLoadError(`网页加载失败（${evt.errorDescription || evt.errorCode}），可点击刷新或用外部浏览器打开。`);
      }
    });

    return () => {
      active = false;
      offEvent();
      onRectRef.current?.(null);
      // Pause playing media & capture exact URL + playback timestamp into session cache while keeping view in LRU pool
      void studyWeb.hide({ key: viewKey, pauseVideo: true }).then((snap) => {
        if (snap && snap.key === viewKey) {
          onSessionRef.current?.({
            url: snap.url || url,
            title: snap.title || title,
            timestampSec: snap.timestampSec ?? null,
          });
        }
      }).catch(() => undefined);
    };
  }, [studyWeb, viewKey, url, title]);

  // Live bounds sync via useLayoutEffect (synchronous on splitter drag/sidebar toggle) + ResizeObserver/window resize
  const lastBoundsKeyRef = useRef('');
  const syncBoundsRef = useRef<() => void>(() => {});
  syncBoundsRef.current = () => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    onRectRef.current?.(rect);
    if (studyWeb) {
      const bounds: StudyWebBounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
      };
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== lastBoundsKeyRef.current) {
        lastBoundsKeyRef.current = key;
        void studyWeb.updateBounds(bounds);
      }
    }
  };

  useLayoutEffect(() => {
    syncBoundsRef.current();
  }, [studyWeb, viewKey, layoutKey]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    lastBoundsKeyRef.current = '';
    const sync = () => syncBoundsRef.current();
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener('resize', sync);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [studyWeb, viewKey]);

  // Strategy A Fallback: freeze 1 frame ONLY when occluded === true (actual overlap with modal/popover)
  const occludedOnceRef = useRef(false);
  useEffect(() => {
    if (!studyWeb) return;
    let cancelled = false;
    if (occluded) {
      occludedOnceRef.current = true;
      void studyWeb.freezeFrame().then((res) => {
        if (cancelled) return;
        setFrozenImage(res?.dataUrl ?? null);
        if (res?.state?.key === viewKey) {
          onSessionRef.current?.({
            url: res.state.url || currentUrl,
            title: res.state.title || pageTitle,
            timestampSec: res.state.timestampSec ?? null,
          });
        }
      }).catch(() => undefined);
    } else if (occludedOnceRef.current) {
      setFrozenImage(null);
      void studyWeb.unfreeze();
    }
    return () => { cancelled = true; };
  }, [studyWeb, occluded, viewKey]);

  const timeBadge = formatTimestamp(timestampSec);

  if (!studyWeb) {
    return (
      <div className="studio-doc-pane">
        <div className="studio-empty-reader">
          <Globe size={28} />
          <h3>{title}</h3>
          <p>内嵌网页与视频视图仅在 Q Electron 桌面端可用，当前可直接在外部浏览器中打开此资料。</p>
          <div className="studio-empty-actions">
            <button type="button" className="primary" onClick={() => void platform.openExternal(url)}>
              <ExternalLink size={14} /> 在外部浏览器打开
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="studio-doc-pane studio-web-pane" data-web-key={viewKey} data-web-occluded={occluded ? 'true' : 'false'}>
      <div className="studio-doc-toolbar studio-web-toolbar">
        <div className="studio-doc-actions">
          <button
            type="button"
            className="quiet-button"
            aria-label="网页后退"
            title="后退"
            disabled={!canGoBack}
            onClick={() => void studyWeb.navigate('back')}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-label="网页前进"
            title="前进"
            disabled={!canGoForward}
            onClick={() => void studyWeb.navigate('forward')}
          >
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-label="刷新网页"
            title="刷新"
            onClick={() => {
              setLoadError('');
              void studyWeb.navigate('reload');
            }}
          >
            <RefreshCw size={14} className={loading ? 'is-spinning' : undefined} />
          </button>
        </div>
        <span className="studio-doc-path studio-web-url" title={currentUrl}>
          {currentUrl}
        </span>
        <div className="studio-doc-actions">
          {timeBadge && (
            <span className="studio-web-time-pill" title="已记录当前播放位置">
              ▶ {timeBadge}
            </span>
          )}
          <button
            type="button"
            className="quiet-button"
            title="在系统默认浏览器中打开"
            onClick={() => void platform.openExternal(currentUrl || url)}
          >
            <ExternalLink size={13} /> 外部打开
          </button>
        </div>
      </div>

      {loadError && <div className="studio-doc-banner is-error" role="alert">{loadError}</div>}

      <div ref={stageRef} className="studio-web-stage" aria-label={`网页资料视图：${pageTitle || title}`}>
        {frozenImage ? (
          <img src={frozenImage} alt="" className="studio-web-freeze" />
        ) : loading ? (
          <p className="studio-doc-empty">正在加载网页资料…</p>
        ) : null}
      </div>
    </div>
  );
}
