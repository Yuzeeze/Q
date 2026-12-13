import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { WeatherCondition, WelcomeWeather } from '../../../shared/home.ts';
import { ApiError, api, isPagesDemo, message } from '../../services/api.ts';
import type { ExtendedWeatherForecast, WeatherCandidate, WeatherProvider } from '../../../server/weatherProxy.ts';
import type { WeatherSecretStatus } from '../../../server/weatherSecrets.ts';

export type WeatherAtmosphere = 'clear' | 'cloudy' | 'fog' | 'rain' | 'storm' | 'snow' | 'wind';

export const weatherConditionMeta: Record<WeatherCondition, { label: string; atmosphere: WeatherAtmosphere }> = {
  clear: { label: '晴', atmosphere: 'clear' },
  partly: { label: '少云', atmosphere: 'clear' },
  cloudy: { label: '多云', atmosphere: 'cloudy' },
  fog: { label: '雾霭', atmosphere: 'fog' },
  rain: { label: '小雨', atmosphere: 'rain' },
  heavyRain: { label: '大雨', atmosphere: 'rain' },
  storm: { label: '雷阵雨', atmosphere: 'storm' },
  snow: { label: '降雪', atmosphere: 'snow' },
  wind: { label: '大风', atmosphere: 'wind' },
};

export type LiveWeather = {
  city: string;
  condition: WeatherCondition;
  label: string;
  temperature: number;
  feelsLike?: number;
  unit: 'c' | 'f';
  isDay: boolean;
  sunrise?: string;
  sunset?: string;
  sunriseMinute?: number;
  sunsetMinute?: number;
  utcOffsetSeconds?: number;
  fetchedAt: number;
};

const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_LIVE_CACHE_ENTRIES = 24;
const STORAGE_PREFIX = 'mlw-welcome-weather:v2:';
type LiveWeatherCacheEntry = { data: LiveWeather; until: number };
const memoryCache = new Map<string, LiveWeatherCacheEntry>();

const geocodingSchema = z.object({
  results: z.array(z.object({
    name: z.string().min(1),
    latitude: z.number().finite(),
    longitude: z.number().finite(),
  })).optional(),
});

const forecastSchema = z.object({
  utc_offset_seconds: z.number().finite().optional(),
  current: z.object({
    temperature_2m: z.number().finite(),
    apparent_temperature: z.number().finite().optional(),
    weather_code: z.number().finite(),
    wind_speed_10m: z.number().finite().optional(),
    is_day: z.number().optional(),
  }),
  daily: z.object({
    sunrise: z.array(z.string()).optional(),
    sunset: z.array(z.string()).optional(),
  }).optional(),
});

function parseIsoLocalTime(raw?: string): { label: string; minute: number } | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/u);
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return undefined;
  }
  return { label: `${match[1]}:${match[2]}`, minute: hours * 60 + minutes };
}

export function mapWmoCode(code: number, windSpeedKmh = 0): { condition: WeatherCondition; label: string } {
  const wmo = Math.round(code);
  if (wmo === 0) return windSpeedKmh >= 34 ? { condition: 'wind', label: '晴 · 大风' } : { condition: 'clear', label: '晴' };
  if (wmo === 1) return windSpeedKmh >= 34 ? { condition: 'wind', label: '晴间多云 · 大风' } : { condition: 'partly', label: '大部晴朗' };
  if (wmo === 2) return windSpeedKmh >= 34 ? { condition: 'wind', label: '少云 · 大风' } : { condition: 'partly', label: '少云' };
  if (wmo === 3) return { condition: 'cloudy', label: '阴' };
  if (wmo === 45 || wmo === 48) return { condition: 'fog', label: wmo === 48 ? '冻雾' : '雾' };
  if (wmo >= 51 && wmo <= 55) return { condition: 'rain', label: wmo === 55 ? '细雨' : '毛毛雨' };
  if (wmo === 56 || wmo === 57) return { condition: 'rain', label: '冻毛毛雨' };
  if (wmo === 61 || wmo === 80) return { condition: 'rain', label: '小雨' };
  if (wmo === 63 || wmo === 81) return { condition: 'rain', label: '中雨' };
  if (wmo === 65 || wmo === 82) return { condition: 'heavyRain', label: '大雨' };
  if (wmo === 66 || wmo === 67) return { condition: 'rain', label: '冻雨' };
  if (wmo === 71 || wmo === 85) return { condition: 'snow', label: '小雪' };
  if (wmo === 73) return { condition: 'snow', label: '中雪' };
  if (wmo === 75 || wmo === 86) return { condition: 'snow', label: '大雪' };
  if (wmo === 77) return { condition: 'snow', label: '雪粒' };
  if (wmo >= 95 && wmo <= 99) return { condition: 'storm', label: wmo === 95 ? '雷阵雨' : '雷阵雨伴冰雹' };
  return { condition: 'cloudy', label: '多云' };
}

export function parseCoordinates(input: string): { latitude: number; longitude: number } | null {
  const match = input.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)$/u);
  if (!match) return null;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}

export function formatTemperature(raw: string, unit: 'c' | 'f'): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[°℃℉]/u.test(trimmed)) return trimmed;
  return `${trimmed}°${unit === 'f' ? 'F' : 'C'}`;
}

function cacheKey(city: string, unit: 'c' | 'f') {
  return `${city.trim().toLowerCase()}|${unit}`;
}

function rememberLiveWeather(key: string, entry: LiveWeatherCacheEntry, now: number) {
  for (const [cachedKey, cached] of memoryCache) {
    if (cached.until <= now) memoryCache.delete(cachedKey);
  }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  if (memoryCache.size > MAX_LIVE_CACHE_ENTRIES) memoryCache.delete(memoryCache.keys().next().value!);
}

function readCached(key: string): LiveWeather | undefined {
  const now = Date.now();
  const hit = memoryCache.get(key);
  if (hit && hit.until > now) {
    rememberLiveWeather(key, hit, now);
    return hit.data;
  }
  memoryCache.delete(key);
  if (typeof sessionStorage === 'undefined') return undefined;
  try {
    const raw = sessionStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { data?: LiveWeather; until?: number };
    if (parsed?.data && typeof parsed.until === 'number' && parsed.until > now) {
      rememberLiveWeather(key, { data: parsed.data, until: parsed.until }, now);
      return parsed.data;
    }
    sessionStorage.removeItem(STORAGE_PREFIX + key);
  } catch { /* sessionStorage is optional */ }
  return undefined;
}

function writeCached(key: string, data: LiveWeather) {
  const now = Date.now();
  const entry = { data, until: now + CACHE_TTL_MS };
  rememberLiveWeather(key, entry, now);
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(entry));
  } catch { /* sessionStorage quota errors are non-fatal */ }
}

async function readProxyJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const { text } = await api<{ text: string }>('/api/home-pages/public-source', 'POST', { url }, signal);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('天气服务返回了无法解析的数据。');
  }
}

async function resolveLocation(query: string, signal?: AbortSignal): Promise<{ name: string; latitude: number; longitude: number }> {
  const coords = parseCoordinates(query);
  if (coords) {
    return { name: `${coords.latitude.toFixed(2)}, ${coords.longitude.toFixed(2)}`, ...coords };
  }
  const candidates = [query.trim()];
  const stripped = query.trim().replace(/(?:特别行政区|市|区|县)$/u, '');
  if (stripped && stripped !== candidates[0]) candidates.push(stripped);

  for (const candidate of candidates) {
    const url = 'https://geocoding-api.open-meteo.com/v1/search?name='
      + encodeURIComponent(candidate) + '&count=1&language=zh&format=json';
    const parsed = geocodingSchema.safeParse(await readProxyJson(url, signal));
    if (!parsed.success) throw new Error('城市查询响应格式异常。');
    const first = parsed.data.results?.[0];
    if (first) return first;
  }
  throw new Error(`未找到城市「${query.trim()}」，可尝试拼音或经纬度（如 31.23, 121.47）。`);
}

export async function fetchLiveWeather(
  city: string,
  unit: 'c' | 'f',
  refresh = false,
  signal?: AbortSignal,
): Promise<LiveWeather> {
  const trimmed = city.trim();
  if (!trimmed) throw new Error('请先输入城市名称或经纬度。');
  if (isPagesDemo) throw new Error('静态演示版暂不支持联网查天气，可切换「手动自定义」模式。');

  const key = cacheKey(trimmed, unit);
  if (!refresh) {
    const cached = readCached(key);
    if (cached) return cached;
  }

  const place = await resolveLocation(trimmed, signal);
  const unitParam = unit === 'f' ? 'fahrenheit' : 'celsius';
  const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}`
    + `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day`
    + `&daily=sunrise,sunset&forecast_days=1`
    + `&temperature_unit=${unitParam}&wind_speed_unit=kmh&timezone=auto`;
  const parsed = forecastSchema.safeParse(await readProxyJson(forecastUrl, signal));
  if (!parsed.success) throw new Error('实时天气响应格式异常。');

  const current = parsed.data.current;
  const mapped = mapWmoCode(current.weather_code, current.wind_speed_10m ?? 0);
  const sunrise = parseIsoLocalTime(parsed.data.daily?.sunrise?.[0]);
  const sunset = parseIsoLocalTime(parsed.data.daily?.sunset?.[0]);
  const rawOffset = parsed.data.utc_offset_seconds;
  const utcOffsetSeconds = rawOffset !== undefined && rawOffset >= -50400 && rawOffset <= 50400
    ? Math.round(rawOffset)
    : undefined;
  const data: LiveWeather = {
    city: place.name,
    condition: mapped.condition,
    label: mapped.label,
    temperature: Math.round(current.temperature_2m),
    feelsLike: current.apparent_temperature !== undefined ? Math.round(current.apparent_temperature) : undefined,
    unit,
    isDay: current.is_day !== 0,
    ...(sunrise ? { sunrise: sunrise.label, sunriseMinute: sunrise.minute } : {}),
    ...(sunset ? { sunset: sunset.label, sunsetMinute: sunset.minute } : {}),
    ...(utcOffsetSeconds !== undefined ? { utcOffsetSeconds } : {}),
    fetchedAt: Date.now(),
  };
  writeCached(key, data);
  return data;
}

export const searchWeatherCandidates = (provider: WeatherProvider, query: string, signal?: AbortSignal) =>
  api<{ candidates: WeatherCandidate[] }>('/api/weather/search', 'POST', { provider, query }, signal);

export async function fetchExtendedWeather(config: WelcomeWeather, force = false, signal?: AbortSignal) {
  if (isPagesDemo) throw new Error('静态演示版可在天气设置中使用手动模式。');
  const provider = config.provider ?? 'openmeteo';
  try {
    return await api<ExtendedWeatherForecast>('/api/weather/forecast', 'POST', {
      provider, city: config.city, resolved: config.resolved, unit: config.unit, includeAqi: config.includeAqi, force,
    }, signal);
  } catch (error) {
    if (provider !== 'openmeteo' || !(error instanceof ApiError) || error.status !== 404 || error.code !== 'request_failed') throw error;
    const live = await fetchLiveWeather(config.city, config.unit, force, signal);
    return { ...live, provider, hourly: [], daily: [] } satisfies ExtendedWeatherForecast;
  }
}

export const loadWeatherSecret = (signal?: AbortSignal) =>
  api<WeatherSecretStatus>('/api/weather/secret', 'GET', undefined, signal);
export const saveWeatherSecret = (host: string, apiKey: string) =>
  api<WeatherSecretStatus>('/api/weather/secret', 'PUT', { host, apiKey });
export const clearWeatherSecret = () => api<WeatherSecretStatus>('/api/weather/secret', 'DELETE', {});

const forecastCache = new Map<string, ExtendedWeatherForecast>();

export function useWelcomeWeather(config?: WelcomeWeather) {
  const enabled = Boolean(config?.enabled && config.mode === 'auto' && config.city.trim());
  const source = useRef(config);
  source.current = config;
  const key = JSON.stringify([config?.provider ?? 'openmeteo', config?.city.trim(), config?.unit, config?.resolved, config?.includeAqi]);
  const [state, setState] = useState<{ key?: string; data?: ExtendedWeatherForecast; loading: boolean; error: string }>(
    { loading: enabled, error: '' });

  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback((force: boolean) => {
    const current = source.current;
    if (!enabled || !current) {
      abortRef.current?.abort();
      setState({ loading: false, error: '' });
      return;
    }
    const id = ++requestIdRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (!force) {
      const cached = forecastCache.get(key);
      if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        setState({ key, data: cached, loading: false, error: '' });
        return;
      }
    }
    setState((prev) => ({ key, data: prev.key === key ? prev.data : undefined, loading: true, error: '' }));
    void fetchExtendedWeather(current, force, controller.signal).then(
      (data) => {
        if (controller.signal.aborted || requestIdRef.current !== id) return;
        forecastCache.delete(key);
        forecastCache.set(key, data);
        if (forecastCache.size > 24) forecastCache.delete(forecastCache.keys().next().value!);
        setState({ key, data, loading: false, error: '' });
      },
      (failure: unknown) => {
        if (controller.signal.aborted || requestIdRef.current !== id) return;
        setState((prev) => ({ key, data: prev.key === key ? prev.data : undefined, loading: false, error: message(failure) }));
      },
    );
  }, [enabled, key]);

  useEffect(() => {
    load(false);
    if (!enabled) return;
    const timer = window.setInterval(() => load(true), CACHE_TTL_MS);
    return () => {
      window.clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [enabled, load]);

  return {
    data: enabled && state.key === key ? state.data : undefined,
    loading: enabled && (state.key !== key || state.loading),
    error: enabled && state.key === key ? state.error : '',
    refresh: () => load(true),
  };
}
