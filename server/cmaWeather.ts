import type { WeatherCondition } from '../shared/home.ts';
import { AppError } from './filesystem.ts';
import { fetchSafePublic } from './ssrfGuard.ts';
import type { DnsLookupFn } from './ssrfGuard.ts';

const CMA_ALLOWED_HOSTS: ReadonlySet<string> = new Set(['weather.cma.cn']);
const CMA_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CMA_MAX_BYTES = 256 * 1024;
const CMA_DEFAULT_TIMEOUT_MS = 8_000;
const CMA_DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const CMA_DEFAULT_CACHE_MAX_ENTRIES = 128;
const STATION_ID_PATTERN = /^[A-Za-z0-9]{4,12}$/u;
const MAX_STATION_RESULTS = 10;
const MAX_QUERY_LENGTH = 80;
const WIND_STRONG_MS = 9.5; // ~34 km/h (~Beaufort 5-6)

export interface CmaStation {
  id: string;
  name: string;
  detail: string;
  province?: string;
  city?: string;
}

export interface CmaWeatherData {
  stationId: string;
  name: string;
  locationPath?: string;
  condition: WeatherCondition;
  weatherText: string;
  temperature: number;
  feelsLike?: number;
  humidity?: number;
  windDirection?: string;
  windScale?: string;
  windSpeedMs?: number;
  precipitationMm?: number;
  high?: number;
  low?: number;
  lastUpdate?: string;
  fetchedAt: number;
}

export interface CmaRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
}

export interface SearchCmaStationsOptions extends CmaRequestOptions {
  limit?: number;
}

export interface FetchCmaWeatherOptions extends CmaRequestOptions {
  forceRefresh?: boolean;
  cacheTtlMs?: number;
  now?: () => number;
  cache?: CmaWeatherCache;
}

export interface FetchCmaWeatherResult {
  weather: CmaWeatherData;
  cached: boolean;
}

interface CacheRecord {
  weather: CmaWeatherData;
  expiresAt: number;
}

/**
 * Bounded LRU + TTL cache for CMA live weather lookups (default 15 minutes, max 128 stations).
 */
export class CmaWeatherCache {
  readonly #maxEntries: number;
  readonly #defaultTtlMs: number;
  readonly #entries = new Map<string, CacheRecord>();

  constructor(maxEntries = CMA_DEFAULT_CACHE_MAX_ENTRIES, defaultTtlMs = CMA_DEFAULT_CACHE_TTL_MS) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
    this.#defaultTtlMs = Math.max(1, Math.floor(defaultTtlMs));
  }

  get(stationId: string, now = Date.now()): CmaWeatherData | null {
    const existing = this.#entries.get(stationId);
    if (!existing) return null;
    if (existing.expiresAt <= now) {
      this.#entries.delete(stationId);
      return null;
    }
    this.#entries.delete(stationId);
    this.#entries.set(stationId, existing);
    return existing.weather;
  }

  set(stationId: string, weather: CmaWeatherData, ttlMs = this.#defaultTtlMs, now = Date.now()): void {
    this.#entries.delete(stationId);
    if (this.#entries.size >= this.#maxEntries) {
      for (const [key, entry] of this.#entries) {
        if (entry.expiresAt <= now) {
          this.#entries.delete(key);
        }
      }
    }
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    const effectiveTtl = Math.max(1, Math.floor(ttlMs));
    this.#entries.set(stationId, { weather, expiresAt: now + effectiveTtl });
  }

  delete(stationId: string): void {
    this.#entries.delete(stationId);
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }
}

const defaultCmaCache = new CmaWeatherCache();

export function clearCmaWeatherCache(): void {
  defaultCmaCache.clear();
}

export function isValidCmaStationId(stationId: string): boolean {
  return typeof stationId === 'string' && STATION_ID_PATTERN.test(stationId);
}

function normalizeAdminName(value: string): string {
  return value
    .trim()
    .replace(/(?:特别行政区|壮族自治区|回族自治区|维吾尔自治区|自治区|自治州|自治县|省|市|区|县)$/u, '')
    .toLowerCase();
}

function cleanText(value: unknown, maxLength = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (!trimmed || trimmed === '9999' || trimmed === '9999.0' || trimmed === '--' || trimmed === '无') {
    return undefined;
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength).trimEnd() : trimmed;
}

function cleanFiniteNumber(value: unknown, min: number, max: number): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(num)) return undefined;
  // CMA uses 9999 / 999999 as missing-sensor sentinel values.
  if (Math.abs(num) >= 999) return undefined;
  if (num < min || num > max) return undefined;
  return num;
}

function isStrongWind(windSpeedMs?: number, windScale?: string): boolean {
  if (windSpeedMs !== undefined && windSpeedMs >= WIND_STRONG_MS) return true;
  if (!windScale) return false;
  if (/(?:大风|烈风|狂风|暴风|台风|飓风)/u.test(windScale)) return true;
  const scaleMatches = windScale.match(/\d+/gu);
  if (scaleMatches) {
    for (const token of scaleMatches) {
      if (Number(token) >= 6) return true;
    }
  }
  return false;
}

/**
 * Maps Chinese CMA weather descriptions (plus optional live wind/precipitation signals)
 * to the workspace's 9 canonical `WeatherCondition` values.
 */
export function mapCmaWeatherText(
  text: string | undefined,
  options: { windSpeedMs?: number; windScale?: string; precipitationMm?: number } = {},
): { condition: WeatherCondition; label: string } {
  const cleaned = cleanText(text, 40) ?? '';
  const strongWind = isStrongWind(options.windSpeedMs, options.windScale);
  const precip = options.precipitationMm ?? 0;

  if (cleaned) {
    if (/(?:雷|冰雹|强对流|龙卷)/u.test(cleaned)) {
      return { condition: 'storm', label: cleaned };
    }
    if (/(?:雪|冰粒|霰)/u.test(cleaned)) {
      return { condition: 'snow', label: cleaned };
    }
    if (/(?:暴雨|大雨|强降雨|特大暴雨)/u.test(cleaned)) {
      return { condition: 'heavyRain', label: cleaned };
    }
    if (/(?:雨|毛毛雨|阵雨|细雨)/u.test(cleaned)) {
      return { condition: 'rain', label: cleaned };
    }
    if (/(?:雾|霾|沙尘|浮尘|扬沙)/u.test(cleaned)) {
      return { condition: 'fog', label: cleaned };
    }
    if (/(?:大风|狂风|烈风|台风|飓风|暴风)/u.test(cleaned)) {
      return { condition: 'wind', label: cleaned };
    }
    if (precip >= 5) {
      return { condition: 'heavyRain', label: '大雨' };
    }
    if (precip > 0.1) {
      return { condition: 'rain', label: '小雨' };
    }
    if (strongWind) {
      return { condition: 'wind', label: cleaned.includes('风') ? cleaned : `${cleaned} · 大风` };
    }
    if (/(?:少云|晴间多云|大部晴朗|晴转多云|多云转晴)/u.test(cleaned)) {
      return { condition: 'partly', label: cleaned };
    }
    if (/(?:多云|阴)/u.test(cleaned)) {
      return { condition: 'cloudy', label: cleaned };
    }
    if (/晴/u.test(cleaned)) {
      return { condition: 'clear', label: cleaned };
    }
  }

  if (precip >= 5) return { condition: 'heavyRain', label: '大雨' };
  if (precip > 0.1) return { condition: 'rain', label: '小雨' };
  if (strongWind) return { condition: 'wind', label: '大风' };
  return { condition: 'cloudy', label: cleaned || '多云' };
}

async function fetchCmaJson(url: string, options: CmaRequestOptions): Promise<Record<string, unknown>> {
  const response = await fetchSafePublic(url, {
    allowedHosts: CMA_ALLOWED_HOSTS,
    allowHttp: false,
    maxBytes: CMA_MAX_BYTES,
    timeoutMs: options.timeoutMs ?? CMA_DEFAULT_TIMEOUT_MS,
    accept: 'application/json, text/plain, */*',
    userAgent: CMA_BROWSER_USER_AGENT,
    signal: options.signal,
    fetchFn: options.fetchFn,
    lookupFn: options.lookupFn,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new AppError(502, 'cma_http_error', `中国气象局接口返回异常状态码（${response.status}）。`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new AppError(502, 'cma_invalid_json', '中国气象局接口返回了无法解析的数据。');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError(502, 'cma_invalid_payload', '中国气象局接口响应格式异常。');
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.code === 'number' && record.code !== 0) {
    throw new AppError(502, 'cma_api_error', '中国气象局接口返回业务错误。');
  }

  return record;
}

function buildStationDetail(name: string, province?: string, city?: string, country?: string): string {
  const parts: string[] = [];
  const pushUnique = (part: string | undefined) => {
    if (!part) return;
    const norm = normalizeAdminName(part);
    if (!parts.some((existing) => normalizeAdminName(existing) === norm)) {
      parts.push(part);
    }
  };
  if (country && country !== '中国') pushUnique(country);
  pushUnique(province);
  pushUnique(city);
  if (parts.length === 0) pushUnique(name);
  return parts.join(' · ');
}

function parseAutocompleteItem(raw: unknown): CmaStation | null {
  if (typeof raw === 'string') {
    const fields = raw.split('|').map((segment) => segment.trim());
    if (fields.length < 2) return null;
    const id = fields[0];
    const name = cleanText(fields[1], 40);
    if (!isValidCmaStationId(id) || !name) return null;

    // Typical CMA formats:
    // 6+ fields: "58445|安吉|Anji|中国|浙江|湖州"
    // 5 fields:  "54511|北京|Beijing|中国|北京"
    // 4 fields:  "03772|伦敦|London|英国" or "58238|南京|中国|江苏"
    let country: string | undefined;
    let province: string | undefined;
    let city: string | undefined;

    if (fields.length >= 6) {
      country = cleanText(fields[3], 40);
      province = cleanText(fields[4], 40);
      city = cleanText(fields[5], 40);
    } else if (fields.length === 5) {
      country = cleanText(fields[3], 40);
      province = cleanText(fields[4], 40);
    } else if (fields.length === 4) {
      const third = cleanText(fields[2], 40);
      const fourth = cleanText(fields[3], 40);
      if (third && /^[A-Za-z\s'-]+$/u.test(third)) {
        country = fourth;
      } else {
        country = third;
        province = fourth;
      }
    } else if (fields.length === 3) {
      const third = cleanText(fields[2], 40);
      if (third && !/^[A-Za-z\s'-]+$/u.test(third)) {
        province = third;
      }
    }

    const detail = buildStationDetail(name, province, city, country);
    return {
      id,
      name,
      detail,
      ...(province ? { province } : {}),
      ...(city ? { city } : {}),
    };
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const name = cleanText(obj.name, 40);
    if (!isValidCmaStationId(id) || !name) return null;
    const province = cleanText(obj.province, 40);
    const city = cleanText(obj.city, 40);
    const country = cleanText(obj.country, 40);
    const detail = cleanText(obj.detail, 80) ?? buildStationDetail(name, province, city, country);
    return {
      id,
      name,
      detail,
      ...(province ? { province } : {}),
      ...(city ? { city } : {}),
    };
  }

  return null;
}

function parseAutocompleteResponse(payload: Record<string, unknown>): CmaStation[] {
  const rawList = Array.isArray(payload.data) ? payload.data : [];
  const seen = new Set<string>();
  const stations: CmaStation[] = [];
  for (const item of rawList) {
    const station = parseAutocompleteItem(item);
    if (!station || seen.has(station.id)) continue;
    seen.add(station.id);
    stations.push(station);
  }
  return stations;
}

function matchesAllHints(station: CmaStation, hints: readonly string[]): boolean {
  const haystack = [
    station.name,
    station.province ?? '',
    station.city ?? '',
    station.detail,
  ]
    .map((part) => normalizeAdminName(part))
    .join(' ');
  return hints.every((hint) => {
    const norm = normalizeAdminName(hint);
    return !norm || haystack.includes(norm);
  });
}

async function queryAutocompleteRaw(term: string, limit: number, options: CmaRequestOptions): Promise<CmaStation[]> {
  const url = `https://weather.cma.cn/api/autocomplete?q=${encodeURIComponent(term)}&limit=${limit}`;
  const payload = await fetchCmaJson(url, options);
  return parseAutocompleteResponse(payload);
}

/**
 * Searches China Meteorological Administration county/district stations via
 * `weather.cma.cn/api/autocomplete`. Supports province-prefixed queries such as
 * `"浙江 安吉"` by falling back to the locality token and filtering by region hints.
 */
export async function searchCmaStations(
  query: string,
  options: SearchCmaStationsOptions = {},
): Promise<CmaStation[]> {
  if (typeof query !== 'string') return [];
  const trimmed = query.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return [];
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new AppError(400, 'invalid_query', '城市搜索关键词过长。');
  }

  const limit = Math.min(
    MAX_STATION_RESULTS,
    Math.max(1, Math.floor(options.limit ?? MAX_STATION_RESULTS)),
  );

  const tokens = trimmed.split(/[\s,，/·-]+/u).filter(Boolean);
  let results = await queryAutocompleteRaw(trimmed, limit, options);

  if (results.length === 0 && tokens.length > 1) {
    const primaryToken = tokens[tokens.length - 1];
    const regionHints = tokens.slice(0, -1);
    const expanded = await queryAutocompleteRaw(primaryToken, MAX_STATION_RESULTS, options);
    const filtered = expanded.filter((station) => matchesAllHints(station, regionHints));
    results = filtered.length > 0 ? filtered : expanded;

    if (results.length === 0) {
      const strippedPrimary = primaryToken.replace(/(?:市|区|县)$/u, '');
      if (strippedPrimary && strippedPrimary !== primaryToken) {
        const retry = await queryAutocompleteRaw(strippedPrimary, MAX_STATION_RESULTS, options);
        const retryFiltered = retry.filter((station) => matchesAllHints(station, regionHints));
        results = retryFiltered.length > 0 ? retryFiltered : retry;
      }
    }
  } else if (results.length === 0 && tokens.length === 1) {
    const stripped = tokens[0].replace(/(?:特别行政区|市|区|县)$/u, '');
    if (stripped && stripped !== tokens[0]) {
      results = await queryAutocompleteRaw(stripped, limit, options);
    }
  } else if (results.length > 0 && tokens.length > 1) {
    const regionHints = tokens.slice(0, -1);
    const filtered = results.filter((station) => matchesAllHints(station, regionHints));
    if (filtered.length > 0) results = filtered;
  }

  return results.slice(0, limit);
}

interface RawCmaNow {
  temperature?: unknown;
  feelst?: unknown;
  humidity?: unknown;
  windDirection?: unknown;
  windScale?: unknown;
  windSpeed?: unknown;
  precipitation?: unknown;
  weather?: unknown;
  weatherText?: unknown;
}

interface RawCmaDailyItem {
  high?: unknown;
  low?: unknown;
  dayText?: unknown;
  nightText?: unknown;
  dayWindDirection?: unknown;
  dayWindScale?: unknown;
  nightWindDirection?: unknown;
  nightWindScale?: unknown;
}

interface ExtractedCmaEndpoint {
  name?: string;
  locationPath?: string;
  lastUpdate?: string;
  now?: RawCmaNow;
  today?: RawCmaDailyItem;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractCmaEndpointData(payload: Record<string, unknown>): ExtractedCmaEndpoint {
  const data = asObject(payload.data);
  if (!data) return {};
  const location = asObject(data.location);
  const nowObj = asObject(data.now) as RawCmaNow | undefined;
  const dailyArr = Array.isArray(data.daily) ? data.daily : undefined;
  const today = dailyArr && dailyArr.length > 0 ? (asObject(dailyArr[0]) as RawCmaDailyItem | undefined) : undefined;
  return {
    name: cleanText(location?.name, 40),
    locationPath: cleanText(location?.path, 80),
    lastUpdate: cleanText(data.lastUpdate, 40),
    now: nowObj,
    today,
  };
}

/**
 * Fetches live weather and today's high/low forecast for a validated CMA station ID
 * using `weather.cma.cn/api/now/<id>` and `weather.cma.cn/api/weather/view?stationid=<id>`.
 */
export async function fetchCmaWeather(
  stationId: string,
  options: FetchCmaWeatherOptions = {},
): Promise<FetchCmaWeatherResult> {
  const trimmedId = typeof stationId === 'string' ? stationId.trim() : '';
  if (!isValidCmaStationId(trimmedId)) {
    throw new AppError(400, 'invalid_station_id', '气象站点编号无效（需为 4-12 位字母或数字）。');
  }

  const cache = options.cache ?? defaultCmaCache;
  const nowMs = (options.now ?? Date.now)();

  if (!options.forceRefresh) {
    const cached = cache.get(trimmedId, nowMs);
    if (cached) {
      return { weather: cached, cached: true };
    }
  }

  const nowUrl = `https://weather.cma.cn/api/now/${trimmedId}`;
  const viewUrl = `https://weather.cma.cn/api/weather/view?stationid=${trimmedId}`;

  const [nowSettled, viewSettled] = await Promise.allSettled([
    fetchCmaJson(nowUrl, options),
    fetchCmaJson(viewUrl, options),
  ]);

  if (nowSettled.status === 'rejected' && viewSettled.status === 'rejected') {
    const primaryError = nowSettled.reason;
    if (primaryError instanceof AppError) throw primaryError;
    const secondaryError = viewSettled.reason;
    if (secondaryError instanceof AppError) throw secondaryError;
    throw new AppError(502, 'cma_unavailable', '中国气象局实时天气暂时无法获取，请稍后重试。');
  }

  const nowData = nowSettled.status === 'fulfilled' ? extractCmaEndpointData(nowSettled.value) : {};
  const viewData = viewSettled.status === 'fulfilled' ? extractCmaEndpointData(viewSettled.value) : {};

  const primaryNow = nowData.now;
  const fallbackNow = viewData.now;
  const today = viewData.today ?? nowData.today;

  const temperature =
    cleanFiniteNumber(primaryNow?.temperature, -90, 70) ??
    cleanFiniteNumber(fallbackNow?.temperature, -90, 70);

  if (temperature === undefined) {
    throw new AppError(502, 'cma_missing_temperature', '中国气象局未返回有效的实时温度数据。');
  }

  const feelsLike =
    cleanFiniteNumber(primaryNow?.feelst, -100, 80) ??
    cleanFiniteNumber(fallbackNow?.feelst, -100, 80);
  const humidity =
    cleanFiniteNumber(primaryNow?.humidity, 0, 100) ??
    cleanFiniteNumber(fallbackNow?.humidity, 0, 100);
  const windSpeedMs =
    cleanFiniteNumber(primaryNow?.windSpeed, 0, 150) ??
    cleanFiniteNumber(fallbackNow?.windSpeed, 0, 150);
  const precipitationMm =
    cleanFiniteNumber(primaryNow?.precipitation, 0, 500) ??
    cleanFiniteNumber(fallbackNow?.precipitation, 0, 500);
  const windDirection =
    cleanText(primaryNow?.windDirection, 24) ??
    cleanText(fallbackNow?.windDirection, 24) ??
    cleanText(today?.dayWindDirection, 24) ??
    cleanText(today?.nightWindDirection, 24);
  const windScale =
    cleanText(primaryNow?.windScale, 24) ??
    cleanText(fallbackNow?.windScale, 24) ??
    cleanText(today?.dayWindScale, 24) ??
    cleanText(today?.nightWindScale, 24);

  const rawHigh = cleanFiniteNumber(today?.high, -90, 70);
  const rawLow = cleanFiniteNumber(today?.low, -90, 70);
  const high = rawHigh !== undefined && rawLow !== undefined ? Math.max(rawHigh, rawLow) : rawHigh;
  const low = rawHigh !== undefined && rawLow !== undefined ? Math.min(rawHigh, rawLow) : rawLow;

  const rawWeatherText =
    cleanText(primaryNow?.weather, 40) ??
    cleanText(primaryNow?.weatherText, 40) ??
    cleanText(fallbackNow?.weather, 40) ??
    cleanText(fallbackNow?.weatherText, 40) ??
    cleanText(today?.dayText, 40) ??
    cleanText(today?.nightText, 40);

  const mapped = mapCmaWeatherText(rawWeatherText, {
    windSpeedMs,
    windScale,
    precipitationMm,
  });

  const fetchedAt = (options.now ?? Date.now)();
  const weather: CmaWeatherData = {
    stationId: trimmedId,
    name: nowData.name ?? viewData.name ?? trimmedId,
    ...(nowData.locationPath ?? viewData.locationPath
      ? { locationPath: nowData.locationPath ?? viewData.locationPath }
      : {}),
    condition: mapped.condition,
    weatherText: mapped.label,
    temperature: Math.round(temperature * 10) / 10,
    ...(feelsLike !== undefined ? { feelsLike: Math.round(feelsLike * 10) / 10 } : {}),
    ...(humidity !== undefined ? { humidity: Math.round(humidity) } : {}),
    ...(windDirection ? { windDirection } : {}),
    ...(windScale ? { windScale } : {}),
    ...(windSpeedMs !== undefined ? { windSpeedMs: Math.round(windSpeedMs * 10) / 10 } : {}),
    ...(precipitationMm !== undefined ? { precipitationMm: Math.round(precipitationMm * 10) / 10 } : {}),
    ...(high !== undefined ? { high: Math.round(high * 10) / 10 } : {}),
    ...(low !== undefined ? { low: Math.round(low * 10) / 10 } : {}),
    ...(nowData.lastUpdate ?? viewData.lastUpdate
      ? { lastUpdate: nowData.lastUpdate ?? viewData.lastUpdate }
      : {}),
    fetchedAt,
  };

  cache.set(trimmedId, weather, options.cacheTtlMs, fetchedAt);
  return { weather, cached: false };
}
