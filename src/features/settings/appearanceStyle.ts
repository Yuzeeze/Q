import { defaultDialogTransparency } from '../../../shared/appearance.ts';
import type { Appearance } from '../../../shared/appearance.ts';

export const fonts = {
  system: { label: '系统默认', stack: '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif' },
  sans: { label: '简洁字体', stack: 'Inter, DengXian, "Microsoft YaHei UI", Arial, sans-serif' },
  serif: { label: '书本字体', stack: 'Georgia, "Songti SC", SimSun, serif' },
  mono: { label: '等宽字体', stack: '"Cascadia Mono", Consolas, SimHei, "Microsoft YaHei UI", monospace' },
} satisfies Record<Appearance['fontFamily'], { label: string; stack: string }>;

function channels(color: string) {
  return [1, 3, 5].map((index) => Number.parseInt(color.slice(index, index + 2), 16));
}

function luminance(color: string) {
  const [r, g, b] = channels(color).map((value) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

export function contrast(a: string, b: string) {
  const x = luminance(a) + 0.05;
  const y = luminance(b) + 0.05;
  return Math.max(x / y, y / x);
}

function mix(a: string, b: string, amount: number) {
  const end = channels(b);
  return '#' + channels(a).map((start, index) => Math.round(start + (end[index] - start) * amount)
    .toString(16).padStart(2, '0')).join('');
}

function readableTone(color: string, backgrounds: string[], fallback: string) {
  for (let step = 0; step < 20; step++) {
    const candidate = mix(color, fallback, step / 20);
    if (backgrounds.every((background) => contrast(candidate, background) >= 4.5)) return candidate;
  }
  return fallback;
}

function glassPalette(color: string, lightText: boolean, transparency: number) {
  const foreground = lightText ? '#ffffff' : '#000000';
  const solid = lightText ? '#000000' : '#ffffff';
  const scrimColor = lightText ? '#07090d' : '#161c18';
  const scrimOpacity = lightText ? 0.34 : 0.18;
  const scrim = 'rgb(' + channels(scrimColor).join(' ') + ' / ' + scrimOpacity + ')';
  const extremeBackdrop = mix(foreground, scrimColor, scrimOpacity);
  const lightestOrDarkest = (base: string) => {
    const overBackdrop = mix(base, extremeBackdrop, transparency / 100);
    // Include the brightest part of the pane's white sheen in the dark theme.
    return lightText ? mix(overBackdrop, foreground, 0.07) : overBackdrop;
  };
  for (let step = 0; step <= 20; step++) {
    const base = mix(color, solid, step / 20);
    const extreme = lightestOrDarkest(base);
    if (contrast(foreground, extreme) >= 4.75) return { base, extreme, scrim };
  }
  return { base: solid, extreme: lightestOrDarkest(solid), scrim };
}

export function appearanceVariables(appearance: Appearance) {
  const { background, accent, fontFamily, fontSize, dialogTransparency, dialogTint, liquidGlass } = appearance;
  const dark = contrast('#ffffff', background) >= contrast('#000000', background);
  const fallback = dark ? '#ffffff' : '#000000';
  const surface = dark ? mix('#292929', background, 0.66) : '#ffffff';
  const sidebar = dark ? mix('#252525', background, 0.76) : mix('#f0f1eb', background, 0.14);
  const input = dark ? mix(surface, fallback, 0.045) : '#fafbf8';
  const tinted = mix(sidebar, accent, 0.11);
  const selection = contrast(fallback, tinted) >= 4.5 ? tinted : sidebar;
  const backgrounds = [background, surface, sidebar, input, selection];
  const text = readableTone(dark ? '#f1f3ee' : '#292d28', backgrounds, fallback);
  const muted = readableTone(dark ? '#b2bcaf' : '#62695e', backgrounds, fallback);
  const highlight = readableTone(accent, backgrounds, fallback);
  const danger = readableTone(dark ? '#f3a39c' : '#a23832', backgrounds, fallback);
  const transparency = dialogTransparency ?? defaultDialogTransparency;
  const glassOpacity = (100 - transparency) + '%';
  const glassFilter = transparency ? 'blur(18px) saturate(138%)' : 'none';
  const glass = glassPalette(dialogTint ?? mix(surface, background, 0.24), dark, transparency);
  const glassBackgrounds = [...backgrounds, glass.base, glass.extreme];
  const primary = dark ? highlight : mix(highlight, '#000000', 0.06);
  const primaryText = contrast('#ffffff', primary) >= contrast('#000000', primary) ? '#ffffff' : '#000000';
  const variables = {
    '--canvas': background, '--surface': surface, '--sidebar': sidebar, '--input': input,
    '--text': text, '--muted': muted, '--accent': highlight,
    '--accent-soft': selection, '--primary': primary, '--primary-text': primaryText,
    '--border': mix(surface, text, 0.14), '--control-border': mix(surface, text, 0.32),
    '--border-subtle': mix(surface, text, dark ? 0.085 : 0.08),
    '--border-hairline': dark ? 'rgb(255 255 255 / .11)' : 'rgb(255 255 255 / .76)',
    '--border-glass': dark ? 'rgb(255 255 255 / .14)' : 'color-mix(in srgb, var(--border) 74%, rgb(255 255 255 / .64))',
    '--surface-glass': dark ? 'color-mix(in srgb, var(--surface) 74%, transparent)' : 'color-mix(in srgb, var(--surface) 76%, transparent)',
    '--surface-glass-strong': dark ? 'color-mix(in srgb, var(--surface) 86%, transparent)' : 'color-mix(in srgb, var(--surface) 88%, transparent)',
    '--surface-elevated': dark ? mix(surface, '#ffffff', 0.05) : '#ffffff',
    '--shadow-control': dark
      ? '0 1px 2px rgb(0 0 0 / .28), inset 0 1px 0 rgb(255 255 255 / .07)'
      : '0 1px 2px rgb(15 24 18 / .05), inset 0 1px 0 rgb(255 255 255 / .82)',
    '--shadow-card': dark
      ? '0 2px 6px rgb(0 0 0 / .24), 0 10px 28px -8px rgb(0 0 0 / .32), inset 0 1px 0 rgb(255 255 255 / .08)'
      : '0 1px 2px rgb(15 24 18 / .04), 0 8px 24px -6px rgb(15 24 18 / .06), inset 0 1px 0 rgb(255 255 255 / .86)',
    '--shadow-card-hover': dark
      ? '0 16px 38px -10px rgb(0 0 0 / .46), 0 4px 14px -2px rgb(0 0 0 / .3), inset 0 1px 0 rgb(255 255 255 / .13)'
      : '0 16px 36px -10px rgb(15 24 18 / .12), 0 4px 12px -2px rgb(15 24 18 / .06), inset 0 1px 0 rgb(255 255 255 / .94)',
    '--shadow-popover': dark
      ? '0 24px 64px -14px rgb(0 0 0 / .56), 0 8px 22px -6px rgb(0 0 0 / .34), inset 0 1px 0 rgb(255 255 255 / .12)'
      : '0 22px 58px -14px rgb(15 24 18 / .18), 0 8px 20px -6px rgb(15 24 18 / .08), inset 0 1px 0 rgb(255 255 255 / .88)',
    '--danger': danger,
    '--glass-base': glass.base,
    '--glass-opacity': glassOpacity,
    '--glass-filter': glassFilter,
    '--glass-opacity-reduced': dialogTransparency === null ? '100%' : glassOpacity,
    '--glass-filter-reduced': dialogTransparency === null ? 'none' : glassFilter,
    '--glass-scrim': glass.scrim,
    '--glass-text': readableTone(text, glassBackgrounds, fallback),
    '--glass-muted': readableTone(muted, glassBackgrounds, fallback),
    '--glass-accent': readableTone(highlight, glassBackgrounds, fallback),
    '--glass-danger': readableTone(danger, glassBackgrounds, fallback),
    '--font-ui': fonts[fontFamily].stack,
    '--font-num': fontFamily === 'serif' ? '"MLW Serif Digits", ' + fonts[fontFamily].stack : fonts[fontFamily].stack,
    '--font-size': fontSize + 'px',
    '--scheme': dark ? 'dark' : 'light',
    '--card-sheen': dark ? 'rgb(255 255 255 / .055)' : 'rgb(255 255 255 / .34)',
    '--card-sheen-tint': dark ? 'color-mix(in srgb, var(--accent) 9%, transparent)' : 'color-mix(in srgb, var(--accent) 4.5%, transparent)',
    '--card-rim-light': dark ? 'color-mix(in srgb, var(--accent) 44%, rgb(255 255 255 / .24))' : 'color-mix(in srgb, var(--accent) 26%, rgb(255 255 255 / .55))',
    '--sky-base': dark ? mix('#1c1f27', background, 0.58) : mix('#ffffff', background, 0.22),
    '--sky-mix-a': dark ? '24%' : '34%',
    '--sky-mix-b': dark ? '19%' : '30%',
    '--sky-mix-c': dark ? '15%' : '24%',
    '--sky-pill-bg': dark ? 'rgb(255 255 255 / .08)' : 'rgb(255 255 255 / .50)',
    '--sky-pill-bg-hover': dark ? 'rgb(255 255 255 / .15)' : 'rgb(255 255 255 / .74)',
    '--sky-pill-border': dark ? 'rgb(255 255 255 / .15)' : 'rgb(255 255 255 / .78)',
    '--sky-pill-highlight': dark ? 'rgb(255 255 255 / .16)' : 'rgb(255 255 255 / .82)',
    '--sky-pill-shadow': dark
      ? '0 1px 4px rgb(0 0 0 / .24)'
      : '0 1px 3px rgb(16 32 24 / .06), 0 0 0 .5px color-mix(in srgb, var(--accent) 11%, transparent)',
    '--sky-divider': dark ? 'rgb(255 255 255 / .08)' : 'color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / .46))',
    '--sky-rain-core': dark ? 'rgb(186 222 255 / .38)' : 'rgb(70 128 172 / .44)',
    '--sky-rain-tip': dark ? 'rgb(228 243 255 / .76)' : 'rgb(48 108 154 / .74)',
    '--sky-rain-edge': dark ? 'drop-shadow(0 0 2.5px rgb(150 202 255 / .32))' : 'drop-shadow(0.9px 0 0 rgb(255 255 255 / .82))',
    '--sky-snow-core': dark ? 'rgb(255 255 255 / .96)' : '#ffffff',
    '--sky-snow-mid': dark ? 'rgb(206 232 255 / .68)' : 'rgb(154 200 234 / .88)',
    '--sky-snow-shadow': dark
      ? '0 0 6px rgb(196 228 255 / .56)'
      : '0 0 0 .85px rgb(86 138 180 / .44), 0 1.5px 4px rgb(68 118 162 / .34)',
    '--sky-mist-a': dark ? 'rgb(176 208 242 / .22)' : 'rgb(106 152 182 / .24)',
    '--sky-mist-b': dark ? 'rgb(152 198 220 / .14)' : 'rgb(255 255 255 / .62)',
    '--sky-mist-fog-a': dark ? 'rgb(190 218 246 / .32)' : 'rgb(96 142 172 / .32)',
    '--sky-wind-core': dark ? 'rgb(196 232 252 / .64)' : 'rgb(56 122 154 / .56)',
    '--sky-wind-edge': dark ? 'drop-shadow(0 0 5px rgb(162 216 246 / .28))' : 'drop-shadow(0 -1px 0 rgb(255 255 255 / .85))',
    '--sky-star-core': dark ? 'rgb(244 248 255 / .96)' : 'rgb(76 104 182 / .82)',
    '--sky-star-glow': dark
      ? '0 0 7px rgb(198 220 255 / .72)'
      : '0 0 0 1px rgb(255 255 255 / .65), 0 0 7px rgb(104 134 212 / .48)',
    '--sky-flash': dark ? 'rgb(226 240 255 / .38)' : 'rgb(112 138 214 / .32)',
  };
  if (!liquidGlass) return variables;
  return {
    ...variables,
    '--surface-glass': dark ? 'color-mix(in srgb, var(--surface) 46%, transparent)' : 'color-mix(in srgb, var(--surface) 44%, transparent)',
    '--surface-glass-strong': dark ? 'color-mix(in srgb, var(--surface) 64%, transparent)' : 'color-mix(in srgb, var(--surface) 62%, transparent)',
    '--input': dark ? 'color-mix(in srgb, var(--surface) 62%, transparent)' : 'color-mix(in srgb, var(--surface) 48%, transparent)',
    '--border-glass': dark ? 'rgb(255 255 255 / .18)' : 'rgb(255 255 255 / .74)',
    '--border-hairline': dark ? 'rgb(255 255 255 / .22)' : 'rgb(255 255 255 / .92)',
    '--blur-glass': 'blur(26px) saturate(210%)',
    '--blur-subtle': 'blur(18px) saturate(180%)',
    '--shadow-control': dark
      ? '0 2px 6px rgb(0 0 0 / .34), inset 0 1px 0 rgb(255 255 255 / .14), inset 0 -1px 0 rgb(0 0 0 / .22)'
      : '0 2px 6px color-mix(in srgb, var(--accent) 12%, rgb(15 24 40 / .08)), inset 0 1px 0 rgb(255 255 255 / .92), inset 0 -1px 0 rgb(15 24 40 / .05)',
    '--shadow-card': dark
      ? '0 2px 4px rgb(0 0 0 / .34), 0 18px 46px -14px rgb(0 0 0 / .62), inset 0 1px 0 rgb(255 255 255 / .18), inset 0 -1px 0 rgb(255 255 255 / .05)'
      : '0 2px 4px rgb(15 24 40 / .04), 0 18px 42px -14px color-mix(in srgb, var(--accent) 24%, rgb(15 24 40 / .16)), inset 0 1px 0 rgb(255 255 255 / .92), inset 0 -1px 0 rgb(255 255 255 / .36)',
    '--shadow-card-hover': dark
      ? '0 6px 14px rgb(0 0 0 / .44), 0 32px 68px -18px rgb(0 0 0 / .76), inset 0 1.5px 0 rgb(255 255 255 / .26), inset 0 -1px 0 rgb(255 255 255 / .08)'
      : '0 6px 14px rgb(15 24 40 / .06), 0 30px 64px -18px color-mix(in srgb, var(--accent) 32%, rgb(15 24 40 / .22)), inset 0 1.5px 0 rgb(255 255 255 / .98), inset 0 -1px 0 rgb(255 255 255 / .46)',
    '--shadow-popover': dark
      ? '0 32px 76px -16px rgb(0 0 0 / .74), 0 8px 22px -6px rgb(0 0 0 / .46), inset 0 1px 0 rgb(255 255 255 / .22)'
      : '0 30px 70px -16px color-mix(in srgb, var(--accent) 28%, rgb(15 24 40 / .26)), 0 8px 22px -6px rgb(15 24 40 / .1), inset 0 1px 0 rgb(255 255 255 / .94)',
    '--card-sheen': dark ? 'rgb(255 255 255 / .14)' : 'rgb(255 255 255 / .56)',
    '--card-rim-light': dark ? 'color-mix(in srgb, var(--accent) 56%, rgb(255 255 255 / .48))' : 'color-mix(in srgb, var(--accent) 30%, rgb(255 255 255 / .94))',
  };
}
