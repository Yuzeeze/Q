import { useEffect, useRef, useState } from 'react';
import { Camera, Clock, ExternalLink } from 'lucide-react';
import type { FileLocation } from '../../../shared/actions.ts';
import { videoUrl } from '../../services/fileApi.ts';
import { formatSeconds } from './types.ts';

function parseYouTubeId(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.hostname === 'youtu.be') return url.pathname.slice(1).split('/')[0] || undefined;
    if (/(?:^|\.)youtube(?:-nocookie)?\.com$/iu.test(url.hostname)) {
      if (url.pathname === '/watch') return url.searchParams.get('v') || undefined;
      const match = /^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{6,20})/u.exec(url.pathname);
      if (match) return match[1];
    }
  } catch {
    return undefined;
  }
}

function parseBilibili(rawUrl: string): { bvid: string; page: number } | undefined {
  try {
    const url = new URL(rawUrl);
    if (!/(?:^|\.)bilibili\.com$/iu.test(url.hostname)) return;
    const match = /\/video\/(BV[A-Za-z0-9]+)/u.exec(url.pathname);
    if (!match) return;
    const p = Number(url.searchParams.get('p') ?? '1');
    return { bvid: match[1], page: Number.isInteger(p) && p >= 1 ? p : 1 };
  } catch {
    return undefined;
  }
}

export function WebLecturePane({ kind, title, url, location, jumpTime, jumpNonce, canCaptureToNote, onTimeUpdate, onInsertTimestamp, onCaptureFrame, onClose }: {
  kind: 'web' | 'video';
  title: string;
  url?: string;
  location?: FileLocation;
  jumpTime?: number;
  jumpNonce?: number;
  canCaptureToNote: boolean;
  onTimeUpdate?: (seconds: number) => void;
  onInsertTimestamp?: (seconds: number) => void;
  onCaptureFrame?: (dataBase64: string, seconds: number) => Promise<void>;
  onClose: () => void;
}) {
  const [currentTime, setCurrentTime] = useState(0);
  const [rate, setRate] = useState(1);
  const [status, setStatus] = useState('');
  const videoRef = useRef<HTMLVideoElement>(null);
  const ytFrameRef = useRef<HTMLIFrameElement>(null);

  const ytId = kind === 'web' && url ? parseYouTubeId(url) : undefined;
  const bili = kind === 'web' && url ? parseBilibili(url) : undefined;

  useEffect(() => {
    if (kind !== 'video' || !videoRef.current) return;
    videoRef.current.playbackRate = rate;
  }, [kind, rate]);

  useEffect(() => {
    if (jumpTime === undefined || jumpNonce === undefined) return;
    if (kind === 'video' && videoRef.current) {
      videoRef.current.currentTime = jumpTime;
      void videoRef.current.play().catch(() => {});
    } else if (ytId && ytFrameRef.current?.contentWindow) {
      ytFrameRef.current.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func: 'seekTo', args: [jumpTime, true] }),
        'https://www.youtube-nocookie.com',
      );
    }
  }, [jumpTime, jumpNonce, kind, ytId]);

  useEffect(() => {
    if (!ytId) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== 'https://www.youtube-nocookie.com' && event.origin !== 'https://www.youtube.com') return;
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data) as { event?: string; info?: { currentTime?: number } };
        if (parsed.event === 'infoDelivery' && typeof parsed.info?.currentTime === 'number') {
          setCurrentTime(parsed.info.currentTime);
          onTimeUpdate?.(parsed.info.currentTime);
        }
      } catch {
        // Ignore unrelated postMessage frames
      }
    };
    window.addEventListener('message', handleMessage);
    const poll = window.setInterval(() => {
      ytFrameRef.current?.contentWindow?.postMessage(
        JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }),
        'https://www.youtube-nocookie.com',
      );
    }, 1500);
    return () => {
      window.removeEventListener('message', handleMessage);
      window.clearInterval(poll);
    };
  }, [ytId, onTimeUpdate]);

  async function captureFrame() {
    const video = videoRef.current;
    if (!video || !onCaptureFrame || video.videoWidth <= 0) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(1920, video.videoWidth);
      canvas.height = Math.round(canvas.width * (video.videoHeight / video.videoWidth));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      await onCaptureFrame(dataUrl, video.currentTime);
      setStatus('已将当前帧（' + formatSeconds(video.currentTime) + '）插入右侧笔记');
    } catch {
      setStatus('截图失败，请检查右侧是否打开了可写笔记。');
    }
  }

  return <div className="lecture-pane">
    <div className="pane-toolbar">
      <div className="pane-title-group">
        <strong>{title}</strong>
        {kind === 'video' && location && <small className="muted">{location.path}</small>}
        {ytId && <small className="muted">YouTube 无推荐剧场 · 当前 {formatSeconds(currentTime)}</small>}
        {bili && <small className="muted">B 站去弹幕嵌入 · {bili.bvid} P{bili.page}</small>}
      </div>
      <div className="row pane-toolbar-actions">
        {(kind === 'video' || ytId) && onInsertTimestamp && (
          <button type="button" className="quiet-button" onClick={() => onInsertTimestamp(currentTime)}>
            <Clock className="tool-icon" aria-hidden="true" />记时间戳 [{formatSeconds(currentTime)}]
          </button>
        )}
        {kind === 'video' && (
          <select className="compact-select" aria-label="播放倍速" value={String(rate)} onChange={(event) => setRate(Number(event.target.value))}>
            {[0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3].map((speed) => (
              <option key={speed} value={String(speed)}>{speed}x</option>
            ))}
          </select>
        )}
        {kind === 'video' && canCaptureToNote && onCaptureFrame && (
          <button type="button" className="quiet-button" onClick={() => void captureFrame()}>
            <Camera className="tool-icon" aria-hidden="true" />截帧进笔记
          </button>
        )}
        {url && (
          <a className="button-like quiet-button" href={url} target="_blank" rel="noopener noreferrer">
            <ExternalLink className="tool-icon" aria-hidden="true" />新标签打开
          </a>
        )}
        <button type="button" className="quiet-button" onClick={onClose}>关闭</button>
      </div>
    </div>
    {bili && (
      <p className="pane-notice muted">
        已剥离 B 站首页、推荐流与评论区（默认关弹幕）。受浏览器未登录限制画质可能偏低，看代码演示若模糊请点右上角「新标签打开」观看 1080P 原站。
      </p>
    )}
    {kind === 'web' && !ytId && !bili && (
      <p className="pane-notice muted">
        部分网站禁止 iframe 嵌入（如登录态教务/平台）。若下方显示空白或拒绝连接，请点「新标签打开」。
      </p>
    )}
    {status && <p role="status" className="pane-notice">{status}</p>}
    <div className="lecture-stage">
      {kind === 'video' && location && (
        <video
          ref={videoRef}
          className="local-video-player"
          controls
          preload="metadata"
          src={videoUrl(location)}
          onTimeUpdate={(event) => {
            const seconds = event.currentTarget.currentTime;
            setCurrentTime(seconds);
            onTimeUpdate?.(seconds);
          }}
        />
      )}
      {ytId && (
        <iframe
          ref={ytFrameRef}
          title={title}
          className="lecture-iframe"
          src={'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(ytId)
            + '?rel=0&modestbranding=1&enablejsapi=1&origin=' + encodeURIComponent(window.location.origin)}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
          allowFullScreen
          onLoad={() => {
            ytFrameRef.current?.contentWindow?.postMessage(
              JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }),
              'https://www.youtube-nocookie.com',
            );
          }}
        />
      )}
      {bili && (
        <iframe
          title={title}
          className="lecture-iframe"
          src={'https://player.bilibili.com/player.html?bvid=' + encodeURIComponent(bili.bvid)
            + '&p=' + bili.page + '&danmaku=0&high_quality=1&autoplay=0'}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-presentation"
          allowFullScreen
        />
      )}
      {kind === 'web' && url && !ytId && !bili && (
        <iframe
          title={title}
          className="lecture-iframe"
          src={url}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          referrerPolicy="no-referrer"
        />
      )}
    </div>
  </div>;
}
