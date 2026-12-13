import { useEffect, useMemo } from 'react';

/**
 * Generates an optical displacement map based on a rounded-rectangle SDF
 * and a convex G2-like bevel profile (Snell's law refraction approximation).
 *
 * Red channel  = X displacement (128 = neutral)
 * Green channel = Y displacement (128 = neutral)
 * Center region is strictly neutral (128, 128) so text stays 100% sharp.
 */
function createRefractionMap(size: number, cornerRadius: number, bevelWidth: number): string {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(size, size);
  const data = img.data;
  const halfExtent = 1 - cornerRadius;

  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    const ay = Math.abs(ny);
    const qy = ay - halfExtent;

    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const ax = Math.abs(nx);
      const qx = ax - halfExtent;

      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const outside = Math.hypot(ox, oy);
      const inside = Math.min(Math.max(qx, qy), 0);
      const sdf = outside + inside - cornerRadius;

      let r = 128;
      let g = 128;

      if (sdf < 0) {
        const distFromEdge = -sdf;
        if (distFromEdge < bevelWidth) {
          const t = distFromEdge / bevelWidth; // 0 at outer rim -> 1 at flat interior
          const falloff = (1 - t) * (1 - t);
          const ramp = Math.sin(Math.min(1, t * 4.5) * (Math.PI * 0.5));
          const slope = falloff * ramp;

          let gx = 0;
          let gy = 0;
          if (qx > 0 && qy > 0) {
            const len = Math.hypot(qx, qy) || 1;
            gx = (Math.sign(nx) * qx) / len;
            gy = (Math.sign(ny) * qy) / len;
          } else if (qx > qy) {
            gx = Math.sign(nx);
          } else {
            gy = Math.sign(ny);
          }

          // Refract rays inward toward the thicker center (convex lens behavior)
          r = Math.max(0, Math.min(255, Math.round(128 - gx * slope * 124)));
          g = Math.max(0, Math.min(255, Math.round(128 - gy * slope * 124)));
        }
      }

      const idx = (y * size + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  try {
    return canvas.toDataURL('image/png');
  } catch {
    return '';
  }
}

function supportsSvgBackdropFilter(): boolean {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return false;
  if (!CSS.supports('backdrop-filter', 'url(#lg-refract-island)')) return false;
  const ua = navigator.userAgent;
  // Chromium / Edge reliably composite SVG feDisplacementMap in backdrop-filter.
  return /Chrome\/|Edg\/|Chromium\//u.test(ua) && !/Firefox\//u.test(ua);
}

export function LiquidGlassEngine({ enabled }: { enabled: boolean }) {
  const maps = useMemo(() => {
    if (!enabled) return null;
    return {
      island: createRefractionMap(192, 0.34, 0.24),
      card: createRefractionMap(192, 0.16, 0.14),
    };
  }, [enabled]);

  useEffect(() => {
    const root = document.documentElement;
    if (!enabled) {
      delete root.dataset.liquidOptics;
      return;
    }

    root.dataset.liquidOptics = maps?.island && supportsSvgBackdropFilter() ? 'svg' : 'css';
    return () => {
      delete root.dataset.liquidOptics;
    };
  }, [enabled, maps]);

  if (!enabled || !maps?.island) return null;

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      className="lg-optics-svg"
      width="0"
      height="0"
      style={{ position: 'fixed', width: 0, height: 0, pointerEvents: 'none', overflow: 'hidden' }}
    >
      <defs>
        {/* Dynamic Island & Pill Optical Filter: Convex Refraction + Subtle RGB Chromatic Dispersion */}
        <filter
          id="lg-refract-island"
          x="0%"
          y="0%"
          width="100%"
          height="100%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={maps.island}
            x="0%"
            y="0%"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            result="dispMap"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="dispMap"
            scale="16"
            xChannelSelector="R"
            yChannelSelector="G"
            result="dispR"
          />
          <feColorMatrix
            in="dispR"
            type="matrix"
            values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="chanR"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="dispMap"
            scale="13.5"
            xChannelSelector="R"
            yChannelSelector="G"
            result="dispG"
          />
          <feColorMatrix
            in="dispG"
            type="matrix"
            values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="chanG"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="dispMap"
            scale="11"
            xChannelSelector="R"
            yChannelSelector="G"
            result="dispB"
          />
          <feColorMatrix
            in="dispB"
            type="matrix"
            values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
            result="chanB"
          />
          <feBlend in="chanR" in2="chanG" mode="screen" result="chanRG" />
          <feBlend in="chanRG" in2="chanB" mode="screen" result="dispersed" />
        </filter>

        {/* Card & Sidebar Optical Filter: Smooth Convex Rim Refraction (high-FPS lightweight) */}
        <filter
          id="lg-refract-card"
          x="0%"
          y="0%"
          width="100%"
          height="100%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={maps.card}
            x="0%"
            y="0%"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            result="cardMap"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="cardMap"
            scale="9"
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
    </svg>
  );
}
