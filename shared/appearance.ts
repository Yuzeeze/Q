import { z } from 'zod';
import { computeSolarSchedule } from './solarCalc.ts';

export const colorSchema = z.string().regex(/^#[0-9a-f]{6}$/iu).transform((color) => color.toLowerCase());
export const defaultDialogTransparency = 24;
export const maxDialogTransparency = 40;

export const appearancePresetIds = ['paper', 'sand', 'mist', 'night'] as const;
export type AppearancePresetId = typeof appearancePresetIds[number];

export const appearancePresets: ReadonlyArray<{ id: AppearancePresetId; label: string; background: string; accent: string }> = [
  { id: 'paper', label: '纸白', background: '#f5f5f3', accent: '#526647' },
  { id: 'sand', label: '暖沙', background: '#f4ede1', accent: '#765437' },
  { id: 'mist', label: '雾绿', background: '#e9efe6', accent: '#3d644d' },
  { id: 'night', label: '夜读', background: '#201e23', accent: '#b59cf6' },
];

export const appearanceSchema = z.strictObject({
  background: colorSchema,
  accent: colorSchema,
  fontFamily: z.enum(['system', 'sans', 'serif', 'mono']),
  fontSize: z.number().int().min(14).max(20),
  dialogTransparency: z.number().int().min(0).max(maxDialogTransparency).nullable().default(null),
  dialogTint: colorSchema.nullable().default(null),
  liquidGlass: z.boolean().default(false),
  autoSolarTheme: z.boolean().optional(),
  dayPreset: z.enum(appearancePresetIds).optional(),
  nightPreset: z.enum(appearancePresetIds).optional(),
});
export type Appearance = z.infer<typeof appearanceSchema>;

export const defaultAppearance: Appearance = {
  background: '#f5f5f3',
  accent: '#526647',
  fontFamily: 'system',
  fontSize: 15,
  dialogTransparency: null,
  dialogTint: null,
  liquidGlass: false,
};

function parseMinutes(hhmm: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function resolveEffectiveAppearance(
  appearance: Appearance,
  now: Date = new Date(),
  coords?: { latitude?: number; longitude?: number },
): { appearance: Appearance; solarPeriod?: 'day' | 'night'; sunrise?: string; sunset?: string } {
  if (!appearance.autoSolarTheme) return { appearance };
  const lat = coords?.latitude;
  const lon = coords?.longitude;
  const solar = typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon)
    ? computeSolarSchedule(lat, lon, now, -now.getTimezoneOffset() * 60)
    : null;
  const sunriseMin = (solar ? parseMinutes(solar.sunrise) : null) ?? 6 * 60 + 30;
  const sunsetMin = (solar ? parseMinutes(solar.sunset) : null) ?? 18 * 60 + 30;
  const currentMin = now.getHours() * 60 + now.getMinutes();
  const isDay = currentMin >= sunriseMin && currentMin < sunsetMin;
  const presetId = isDay ? (appearance.dayPreset ?? 'mist') : (appearance.nightPreset ?? 'night');
  const preset = appearancePresets.find((entry) => entry.id === presetId) ?? appearancePresets[0];
  return {
    appearance: { ...appearance, background: preset.background, accent: preset.accent },
    solarPeriod: isDay ? 'day' : 'night',
    sunrise: solar?.sunrise ?? '06:30',
    sunset: solar?.sunset ?? '18:30',
  };
}
