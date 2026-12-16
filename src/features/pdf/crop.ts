import type { AiRect } from '../../../shared/ai.ts';

export interface LocalBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PixelCrop {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  norm: AiRect;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function normalizeDragBox(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  stageWidth: number,
  stageHeight: number,
): LocalBox {
  if (stageWidth <= 0 || stageHeight <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x1 = clamp(Math.min(startX, endX), 0, stageWidth);
  const y1 = clamp(Math.min(startY, endY), 0, stageHeight);
  const x2 = clamp(Math.max(startX, endX), 0, stageWidth);
  const y2 = clamp(Math.max(startY, endY), 0, stageHeight);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function mapBoxToCanvasPixels(
  box: LocalBox,
  stageWidth: number,
  stageHeight: number,
  canvasWidth: number,
  canvasHeight: number,
): PixelCrop | null {
  if (stageWidth <= 0 || stageHeight <= 0 || canvasWidth <= 0 || canvasHeight <= 0) return null;
  if (box.w < 8 || box.h < 8) return null;
  const rx = clamp(box.x / stageWidth, 0, 1);
  const ry = clamp(box.y / stageHeight, 0, 1);
  const rw = clamp(box.w / stageWidth, 0.001, 1 - rx);
  const rh = clamp(box.h / stageHeight, 0.001, 1 - ry);
  const sx = clamp(Math.floor(rx * canvasWidth), 0, Math.max(0, canvasWidth - 1));
  const sy = clamp(Math.floor(ry * canvasHeight), 0, Math.max(0, canvasHeight - 1));
  const sw = clamp(Math.round(rw * canvasWidth), 1, canvasWidth - sx);
  const sh = clamp(Math.round(rh * canvasHeight), 1, canvasHeight - sy);
  return {
    sx,
    sy,
    sw,
    sh,
    norm: {
      x: Number(rx.toFixed(4)),
      y: Number(ry.toFixed(4)),
      w: Number(rw.toFixed(4)),
      h: Number(rh.toFixed(4)),
    },
  };
}

export function cropCanvasRegion(source: HTMLCanvasElement, crop: PixelCrop): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = crop.sw;
  out.height = crop.sh;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('无法创建截图画布。');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, out.width, out.height);
  return out;
}
