import * as THREE from 'three';

const FONT = '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", "SimSun", "KaiTi", serif';

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function finish(canvas, srgb) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  return tex;
}

// Square-spiral meander (回纹): the classical "return" motif, drawn as one stroked path per unit.
function meander(g, x, y, s) {
  const pts = [
    [0, 1], [0, 0], [1, 0], [1, 1], [0.2, 1], [0.2, 0.2],
    [0.8, 0.2], [0.8, 0.8], [0.4, 0.8], [0.4, 0.4], [0.6, 0.4],
  ];
  g.beginPath();
  pts.forEach(([px, py], i) => {
    const X = x + px * s;
    const Y = y + py * s;
    if (i === 0) g.moveTo(X, Y);
    else g.lineTo(X, Y);
  });
  g.stroke();
}

/**
 * Textures for one ring band. u runs along the arc (one repeat per segment), v across the band.
 * Returns colour, roughness, bump and emissive maps that share the same engraving layout.
 */
export function makeBandTextures({ units = 11, variant = 'meander' } = {}) {
  const W = 1024;
  const H = 256;
  const col = makeCanvas(W, H);
  const rough = makeCanvas(W, H);
  const bump = makeCanvas(W, H);
  const emis = makeCanvas(W, H);
  const c = col.getContext('2d');
  const r = rough.getContext('2d');
  const b = bump.getContext('2d');
  const e = emis.getContext('2d');

  c.fillStyle = '#9a7d55';
  c.fillRect(0, 0, W, H);
  r.fillStyle = 'rgb(0,112,0)';
  r.fillRect(0, 0, W, H);
  b.fillStyle = 'rgb(128,128,128)';
  b.fillRect(0, 0, W, H);
  e.fillStyle = '#000';
  e.fillRect(0, 0, W, H);

  const groove = (y, w = 3) => {
    c.fillStyle = '#4b3b27';
    c.fillRect(0, y - w / 2, W, w);
    r.fillStyle = 'rgb(0,190,0)';
    r.fillRect(0, y - w / 2, W, w);
    b.fillStyle = 'rgb(52,52,52)';
    b.fillRect(0, y - w / 2, W, w);
  };
  const inlay = (y, w, glow) => {
    c.fillStyle = '#f0cf92';
    c.fillRect(0, y - w / 2, W, w);
    r.fillStyle = 'rgb(0,48,0)';
    r.fillRect(0, y - w / 2, W, w);
    b.fillStyle = 'rgb(176,176,176)';
    b.fillRect(0, y - w / 2, W, w);
    if (glow) {
      e.fillStyle = glow;
      e.fillRect(0, y - w / 2, W, w);
    }
  };

  groove(H * 0.14, 4);
  groove(H * 0.86, 4);
  inlay(H * 0.185, 3, '#ffbe73');
  inlay(H * 0.815, 3, '#ffbe73');

  // fine graduations along both rims
  const ticks = variant === 'scale' ? 64 : 40;
  for (let i = 0; i < ticks; i++) {
    const x = ((i + 0.5) / ticks) * W;
    const long = i % 4 === 0;
    const len = long ? H * 0.085 : H * 0.05;
    for (const [y0, dir] of [[H * 0.025, 1], [H * 0.975, -1]]) {
      c.fillStyle = '#3d2f1f';
      c.fillRect(x - 1.5, dir > 0 ? y0 : y0 - len, 3, len);
      b.fillStyle = 'rgb(60,60,60)';
      b.fillRect(x - 1.5, dir > 0 ? y0 : y0 - len, 3, len);
      r.fillStyle = 'rgb(0,185,0)';
      r.fillRect(x - 1.5, dir > 0 ? y0 : y0 - len, 3, len);
    }
  }

  if (variant === 'meander') {
    const s = W / units;
    const y0 = (H - s) / 2;
    const stroke = (ctx, style, lw) => {
      ctx.strokeStyle = style;
      ctx.lineWidth = lw;
      ctx.lineJoin = 'miter';
      ctx.lineCap = 'square';
      for (let i = 0; i < units; i++) meander(ctx, i * s + s * 0.07, y0 + s * 0.07, s * 0.86);
    };
    stroke(c, '#f2d59c', s * 0.055);
    stroke(r, 'rgb(0,44,0)', s * 0.055);
    stroke(b, 'rgb(182,182,182)', s * 0.055);
  } else {
    // vernier scale: long, medium and short graduations over the whole face
    const n = 96;
    for (let i = 0; i < n; i++) {
      const x = ((i + 0.5) / n) * W;
      const len = i % 8 === 0 ? H * 0.42 : i % 4 === 0 ? H * 0.3 : H * 0.2;
      const y = (H - len) / 2;
      c.fillStyle = i % 8 === 0 ? '#f0cf92' : '#3d2f1f';
      c.fillRect(x - 1.5, y, 3, len);
      b.fillStyle = i % 8 === 0 ? 'rgb(170,170,170)' : 'rgb(64,64,64)';
      b.fillRect(x - 1.5, y, 3, len);
      if (i % 8 === 0) {
        e.fillStyle = '#c98f4e';
        e.fillRect(x - 1.5, y, 3, len);
      }
    }
  }

  return {
    map: finish(col, true),
    roughnessMap: finish(rough, false),
    bumpMap: finish(bump, false),
    emissiveMap: finish(emis, true),
  };
}

/**
 * Glyph atlas. `labels` are single characters, or two-character terms when `vertical` is set
 * (stacked top to bottom). Returns the texture and the uv rect of every cell.
 */
export function makeGlyphAtlas(labels, { cols, rows, cell = 256, vertical = false } = {}) {
  const c = makeCanvas(cols * cell, rows * cell);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#fff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.shadowColor = 'rgba(255,255,255,0.55)';
  g.shadowBlur = cell * 0.05;
  const rects = [];
  labels.forEach((label, i) => {
    const cx = ((i % cols) + 0.5) * cell;
    const cy = (Math.floor(i / cols) + 0.5) * cell;
    if (vertical) {
      const chars = [...label];
      const fs = cell * 0.44;
      g.font = `600 ${fs}px ${FONT}`;
      const step = cell * 0.46;
      const y0 = cy - ((chars.length - 1) * step) / 2;
      chars.forEach((ch, k) => g.fillText(ch, cx, y0 + k * step + fs * 0.04));
    } else {
      const fs = cell * 0.72;
      g.font = `600 ${fs}px ${FONT}`;
      g.fillText(label, cx, cy + fs * 0.04);
    }
    const u0 = (i % cols) / cols;
    const v1 = 1 - Math.floor(i / cols) / rows;
    rects.push([u0, v1 - 1 / rows, 1 / cols, 1 / rows]);
  });
  const tex = finish(c, true);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  return { tex, rects };
}
