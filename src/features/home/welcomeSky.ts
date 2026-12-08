import type { WeatherCondition } from '../../../shared/home.ts';

export type SkyPhase = 'dawn' | 'morning' | 'afternoon' | 'dusk' | 'evening' | 'night';

type SkyStop = {
  minute: number;
  phase: SkyPhase;
  label: string;
  poem: string;
  primary: [number, number, number];
  secondary: [number, number, number];
  accent: [number, number, number];
};

const stops: readonly SkyStop[] = [
  { minute: 30, phase: 'night', label: '深夜', poem: '万籁俱寂', primary: [104, 138, 212], secondary: [108, 178, 198], accent: [158, 146, 222] },
  { minute: 300, phase: 'dawn', label: '拂晓', poem: '微光初醒', primary: [255, 200, 182], secondary: [164, 214, 246], accent: [255, 232, 192] },
  { minute: 540, phase: 'morning', label: '晨光', poem: '清风朗日', primary: [142, 214, 188], secondary: [164, 224, 234], accent: [244, 236, 184] },
  { minute: 780, phase: 'afternoon', label: '午后', poem: '晴光正好', primary: [136, 208, 188], secondary: [160, 218, 230], accent: [218, 236, 198] },
  { minute: 1050, phase: 'dusk', label: '暮色', poem: '余晖温柔', primary: [255, 192, 158], secondary: [224, 182, 226], accent: [178, 202, 242] },
  { minute: 1230, phase: 'evening', label: '入夜', poem: '灯火可亲', primary: [132, 164, 228], secondary: [136, 194, 212], accent: [186, 168, 232] },
];

export const skyPresets: readonly { phase: SkyPhase; label: string; minute: number }[] = [
  { phase: 'dawn', label: '拂晓', minute: 345 },
  { phase: 'morning', label: '晨光', minute: 570 },
  { phase: 'afternoon', label: '午后', minute: 810 },
  { phase: 'dusk', label: '暮色', minute: 1065 },
  { phase: 'evening', label: '入夜', minute: 1245 },
  { phase: 'night', label: '深夜', minute: 60 },
];

export type SolarSchedule = {
  sunriseMinute: number;
  sunsetMinute: number;
};

export type SkyTimeOptions = {
  solar?: SolarSchedule;
  utcOffsetSeconds?: number;
};

type PhaseBoundaries = {
  dawnStart: number;
  morningStart: number;
  afternoonStart: number;
  duskStart: number;
  eveningStart: number;
  nightStart: number;
};

const defaultBoundaries: PhaseBoundaries = {
  dawnStart: 300,
  morningStart: 540,
  afternoonStart: 720,
  duskStart: 1020,
  eveningStart: 1170,
  nightStart: 1320,
};

function isValidSolar(solar?: SolarSchedule): solar is SolarSchedule {
  if (!solar) return false;
  const { sunriseMinute, sunsetMinute } = solar;
  return Number.isFinite(sunriseMinute)
    && Number.isFinite(sunsetMinute)
    && sunriseMinute >= 60
    && sunsetMinute <= 1380
    && sunsetMinute - sunriseMinute >= 180;
}

export function resolveSkyBoundaries(solar?: SolarSchedule): PhaseBoundaries {
  if (!isValidSolar(solar)) return defaultBoundaries;
  const { sunriseMinute: sunrise, sunsetMinute: sunset } = solar;
  const solarNoon = Math.round((sunrise + sunset) / 2);
  const dawnStart = Math.max(0, Math.round(sunrise - 45));
  const morningStart = Math.min(solarNoon - 30, Math.round(sunrise + 60));
  const afternoonStart = Math.max(morningStart + 30, solarNoon);
  const duskStart = Math.max(afternoonStart + 30, Math.round(sunset - 45));
  const eveningStart = Math.min(1380, Math.round(sunset + 35));
  const nightStart = Math.min(1410, Math.max(eveningStart + 45, 22 * 60));
  if (!(dawnStart < morningStart && morningStart < afternoonStart && afternoonStart < duskStart && duskStart < eveningStart && eveningStart < nightStart)) {
    return defaultBoundaries;
  }
  return { dawnStart, morningStart, afternoonStart, duskStart, eveningStart, nightStart };
}

function resolveStops(solar?: SolarSchedule): readonly SkyStop[] {
  if (!isValidSolar(solar)) return stops;
  const b = resolveSkyBoundaries(solar);
  const minutes = [
    Math.min(30, Math.max(0, b.dawnStart - 60)),
    Math.round(solar.sunriseMinute),
    Math.round((b.morningStart + b.afternoonStart) / 2),
    Math.round((b.afternoonStart + b.duskStart) / 2),
    Math.round(solar.sunsetMinute),
    Math.round((b.eveningStart + b.nightStart) / 2),
  ];
  for (let i = 1; i < minutes.length; i++) {
    if (minutes[i] <= minutes[i - 1]) return stops;
  }
  if (minutes[minutes.length - 1] >= MINUTES_PER_DAY) return stops;
  return stops.map((stop, index) => ({ ...stop, minute: minutes[index] }));
}

export function localMinuteOfDay(date: Date, utcOffsetSeconds?: number): number {
  if (utcOffsetSeconds !== undefined && Number.isFinite(utcOffsetSeconds) && utcOffsetSeconds >= -50400 && utcOffsetSeconds <= 50400) {
    const shifted = new Date(date.getTime() + utcOffsetSeconds * 1000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes() + shifted.getUTCSeconds() / 60;
  }
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
}

export function formatMinuteClock(minuteOfDay: number): string {
  const m = Math.floor(((minuteOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY);
  const hh = String(Math.floor(m / 60)).padStart(2, '0');
  const mm = String(m % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

const MINUTES_PER_DAY = 1440;

function toHex(rgb: [number, number, number]): string {
  return '#' + rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('');
}

function lerpRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  // Smoothstep keeps transitions serene around keyframe peaks.
  const eased = t * t * (3 - 2 * t);
  return [
    a[0] + (b[0] - a[0]) * eased,
    a[1] + (b[1] - a[1]) * eased,
    a[2] + (b[2] - a[2]) * eased,
  ];
}

export function skyPhaseForMinute(minuteOfDay: number, solar?: SolarSchedule): { phase: SkyPhase; label: string; poem: string } {
  const m = ((minuteOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const b = resolveSkyBoundaries(solar);
  if (m >= b.dawnStart && m < b.morningStart) return { phase: 'dawn', label: '拂晓', poem: '微光初醒' };
  if (m >= b.morningStart && m < b.afternoonStart) return { phase: 'morning', label: '晨光', poem: '清风朗日' };
  if (m >= b.afternoonStart && m < b.duskStart) return { phase: 'afternoon', label: '午后', poem: '晴光正好' };
  if (m >= b.duskStart && m < b.eveningStart) return { phase: 'dusk', label: '暮色', poem: '余晖温柔' };
  if (m >= b.eveningStart && m < b.nightStart) return { phase: 'evening', label: '入夜', poem: '灯火可亲' };
  return { phase: 'night', label: '深夜', poem: '万籁俱寂' };
}

export type WelcomeSky = {
  phase: SkyPhase;
  label: string;
  poem: string;
  colorA: string;
  colorB: string;
  colorC: string;
  dayProgress: number;
};

export function getWelcomeSkyAtMinute(minuteOfDay: number, solar?: SolarSchedule): WelcomeSky {
  const m = ((minuteOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const activeStops = resolveStops(solar);
  let prev = activeStops[activeStops.length - 1];
  let next = activeStops[0];
  let span = MINUTES_PER_DAY - prev.minute + next.minute;
  let offset = m >= prev.minute ? m - prev.minute : MINUTES_PER_DAY - prev.minute + m;

  for (let i = 0; i < activeStops.length - 1; i++) {
    if (m >= activeStops[i].minute && m < activeStops[i + 1].minute) {
      prev = activeStops[i];
      next = activeStops[i + 1];
      span = next.minute - prev.minute;
      offset = m - prev.minute;
      break;
    }
  }

  const ratio = span > 0 ? offset / span : 0;
  const info = skyPhaseForMinute(m, solar);
  return {
    ...info,
    colorA: toHex(lerpRgb(prev.primary, next.primary, ratio)),
    colorB: toHex(lerpRgb(prev.secondary, next.secondary, ratio)),
    colorC: toHex(lerpRgb(prev.accent, next.accent, ratio)),
    dayProgress: Math.max(0, Math.min(1, m / MINUTES_PER_DAY)),
  };
}

export function getWelcomeSky(date: Date, options?: SkyTimeOptions): WelcomeSky {
  return getWelcomeSkyAtMinute(localMinuteOfDay(date, options?.utcOffsetSeconds), options?.solar);
}

function parseHex(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function mixHex(hex: string, target: [number, number, number], amount: number): string {
  const [r, g, b] = parseHex(hex);
  return toHex([
    r + (target[0] - r) * amount,
    g + (target[1] - g) * amount,
    b + (target[2] - b) * amount,
  ]);
}

type WeatherTint = {
  a: [number, number, number];
  b: [number, number, number];
  c: [number, number, number];
  amount: number;
};

// Phase-aware cool/pearl palettes prevent RGB complementary mixing (e.g. dusk peach + rain slate -> muddy brown).
const weatherSkyTints: Partial<Record<WeatherCondition, WeatherTint>> = {
  clear: { a: [252, 244, 216], b: [198, 234, 248], c: [242, 250, 244], amount: 0.14 },
  cloudy: { a: [174, 206, 220], b: [168, 214, 204], c: [212, 224, 236], amount: 0.44 },
  fog: { a: [192, 218, 218], b: [198, 224, 214], c: [216, 228, 236], amount: 0.56 },
  rain: { a: [142, 196, 222], b: [148, 210, 198], c: [192, 216, 238], amount: 0.62 },
  heavyRain: { a: [122, 174, 212], b: [130, 194, 190], c: [174, 194, 228], amount: 0.72 },
  storm: { a: [108, 146, 206], b: [120, 178, 196], c: [168, 158, 224], amount: 0.78 },
  snow: { a: [186, 222, 248], b: [204, 228, 246], c: [224, 218, 248], amount: 0.66 },
  wind: { a: [140, 212, 220], b: [160, 224, 204], c: [192, 228, 240], amount: 0.42 },
};

const warmTwilightWeatherTints: Partial<Record<WeatherCondition, WeatherTint>> = {
  // Keep misty aqua/celadon separate from a delicate lilac twilight orb so warm and cool never flatten into khaki.
  cloudy: { a: [180, 206, 228], b: [168, 212, 204], c: [236, 208, 226], amount: 0.82 },
  fog: { a: [192, 216, 224], b: [188, 218, 212], c: [226, 214, 232], amount: 0.84 },
  rain: { a: [146, 194, 226], b: [150, 208, 200], c: [206, 194, 236], amount: 0.88 },
  heavyRain: { a: [124, 172, 214], b: [132, 192, 192], c: [184, 178, 226], amount: 0.9 },
  storm: { a: [110, 144, 206], b: [122, 178, 198], c: [172, 156, 224], amount: 0.92 },
  snow: { a: [188, 222, 248], b: [202, 226, 244], c: [228, 216, 248], amount: 0.88 },
  wind: { a: [152, 210, 226], b: [162, 220, 206], c: [222, 208, 238], amount: 0.72 },
};

const weatherPoems: Partial<Record<WeatherCondition, string>> = {
  cloudy: '云淡风轻',
  fog: '薄雾轻岚',
  rain: '细雨微凉',
  heavyRain: '雨声入窗',
  storm: '听雨静思',
  snow: '落雪无声',
  wind: '清风拂案',
};

export function applyWeatherToSky(sky: WelcomeSky, condition?: WeatherCondition): WelcomeSky {
  if (!condition) return sky;
  const poem = weatherPoems[condition] ?? sky.poem;
  if (condition === 'clear' && (sky.phase === 'evening' || sky.phase === 'night')) return sky;
  const isWarmTwilight = sky.phase === 'dusk' || sky.phase === 'dawn';
  const tint = (isWarmTwilight ? warmTwilightWeatherTints[condition] : undefined) ?? weatherSkyTints[condition];
  if (!tint) return { ...sky, poem };
  return {
    ...sky,
    poem,
    colorA: mixHex(sky.colorA, tint.a, tint.amount),
    colorB: mixHex(sky.colorB, tint.b, tint.amount),
    colorC: mixHex(sky.colorC, tint.c, tint.amount),
  };
}
