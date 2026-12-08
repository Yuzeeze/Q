import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { WeatherCondition } from '../shared/home.ts';
import { fetchCmaWeather, isValidCmaStationId, mapCmaWeatherText, searchCmaStations } from './cmaWeather.ts';
import type { CmaWeatherCache } from './cmaWeather.ts';
import { AppError } from './filesystem.ts';
import { readResponseBody } from './responseBody.ts';
import { assertPublicUrl, fetchSafePublic, isBlockedIp } from './ssrfGuard.ts';
import type { DnsLookupFn, VerifiedPublicUrl } from './ssrfGuard.ts';
import { normalizeQWeatherHost } from './weatherSecrets.ts';
import type { QWeatherCredentials, WeatherSecretsStore } from './weatherSecrets.ts';

const OPEN_METEO_GEO_HOSTS: ReadonlySet<string> = new Set(['geocoding-api.open-meteo.com']);
const OPEN_METEO_FORECAST_HOSTS: ReadonlySet<string> = new Set(['api.open-meteo.com']);
const OPEN_METEO_AQI_HOSTS: ReadonlySet<string> = new Set(['air-quality-api.open-meteo.com']);
const CMA_HOSTS: ReadonlySet<string> = new Set(['weather.cma.cn']);
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WEATHER_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 8_500;

export type WeatherProvider = 'openmeteo' | 'cma' | 'qweather';

export interface WeatherCandidate {
  id: string;
  name: string;
  detail?: string;
  latitude?: number;
  longitude?: number;
}

export interface HourlyWeatherPoint {
  time: string;
  temperature: number;
  precipitationProbability?: number;
  condition: WeatherCondition;
  label: string;
}

export interface DailyWeatherPoint {
  date: string;
  high: number;
  low: number;
  condition: WeatherCondition;
  label: string;
  precipitationProbability?: number;
  sunrise?: string;
  sunset?: string;
}

export interface ExtendedWeatherForecast {
  provider: WeatherProvider;
  city: string;
  stationId?: string;
  condition: WeatherCondition;
  label: string;
  temperature: number;
  feelsLike?: number;
  high?: number;
  low?: number;
  humidity?: number;
  windSpeedKmh?: number;
  windDirection?: string;
  windScale?: string;
  aqi?: number;
  pm25?: number;
  unit: 'c' | 'f';
  isDay: boolean;
  sunrise?: string;
  sunset?: string;
  sunriseMinute?: number;
  sunsetMinute?: number;
  utcOffsetSeconds?: number;
  hourly: HourlyWeatherPoint[];
  daily: DailyWeatherPoint[];
  alarm?: string;
  fetchedAt: number;
}

export interface WeatherNetworkOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
  now?: () => number;
  cmaCache?: CmaWeatherCache;
  secretsStore?: WeatherSecretsStore;
  qweatherCredentials?: QWeatherCredentials;
}

export interface SearchWeatherCandidatesInput {
  provider: WeatherProvider;
  query: string;
  qweatherHost?: string;
  limit?: number;
}

export interface FetchExtendedWeatherInput {
  provider: WeatherProvider;
  city: string;
  resolved?: WeatherCandidate;
  unit: 'c' | 'f';
  includeAqi?: boolean;
  qweatherHost?: string;
  force?: boolean;
}

function toDisplayTemperature(celsius: number, unit: 'c' | 'f'): number {
  const value = unit === 'f' ? celsius * 9 / 5 + 32 : celsius;
  return Math.round(value * 10) / 10;
}

function parseClockMinute(raw?: string): { label: string; minute: number } | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const isoMatch = trimmed.match(/^\d{4}[-/]\d{2}[-/]\d{2}[T\s](\d{2}):(\d{2})/u);
  const hmMatch = isoMatch ?? trimmed.match(/^(\d{1,2}):(\d{2})$/u);
  if (!hmMatch) return undefined;
  const hours = Number(hmMatch[1]);
  const minutes = Number(hmMatch[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return undefined;
  }
  return {
    label: `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
    minute: hours * 60 + minutes,
  };
}

function parseCoordinates(input: string): { latitude: number; longitude: number } | null {
  const match = input.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)$/u);
  if (!match) return null;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}

function mapWmoCode(code: number, windSpeedKmh = 0): { condition: WeatherCondition; label: string } {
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

function degreesToWindDirection(degrees: unknown): string | undefined {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return undefined;
  const dirs = ['北风', '东北风', '东风', '东南风', '南风', '西南风', '西风', '西北风'];
  const normalized = ((degrees % 360) + 360) % 360;
  return dirs[Math.round(normalized / 45) % 8];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(num) ? num : undefined;
}

async function fetchPublicJson(
  url: string,
  allowedHosts: ReadonlySet<string>,
  options: WeatherNetworkOptions,
  userAgent?: string,
): Promise<Record<string, unknown>> {
  const response = await fetchSafePublic(url, {
    allowedHosts,
    allowHttp: false,
    maxBytes: WEATHER_MAX_BYTES,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    accept: 'application/json, text/plain, */*',
    ...(userAgent ? { userAgent } : {}),
    signal: options.signal,
    fetchFn: options.fetchFn,
    lookupFn: options.lookupFn,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new AppError(502, 'weather_http_error', `天气接口返回异常状态码（${response.status}）。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new AppError(502, 'weather_invalid_json', '天气接口返回了无法解析的 JSON。');
  }
  const obj = asObject(parsed);
  if (!obj) {
    throw new AppError(502, 'weather_invalid_payload', '天气接口响应结构异常。');
  }
  return obj;
}

async function readBoundedNodeStream(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const tooLarge = () => new AppError(413, 'response_too_large', '天气响应体积超过安全上限。');
  const rawEncoding = response.headers['content-encoding'];
  const encoding = (Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? '')).trim().toLowerCase();
  if (encoding.includes(',')) {
    response.destroy();
    throw new AppError(502, 'unsupported_encoding', '不支持多层压缩编码。');
  }

  let decoder: ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress> | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip();
  else if (encoding === 'deflate') decoder = createInflate();
  else if (encoding === 'br') decoder = createBrotliDecompress();
  else if (encoding !== '' && encoding !== 'identity') {
    response.destroy();
    throw new AppError(502, 'unsupported_encoding', '不支持的压缩编码。');
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let rawBytes = 0;
    let decodedBytes = 0;
    const chunks: Buffer[] = [];

    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      response.destroy();
      decoder?.destroy();
      reject(error);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!response.complete && !response.destroyed) response.destroy();
      if (decoder && !decoder.destroyed) decoder.destroy();
      resolve(new Uint8Array(Buffer.concat(chunks, decodedBytes)));
    };
    const onAbort = () => {
      const reason = signal.reason;
      fail(reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '请求超时或已取消。'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const output: Readable = decoder ?? response;
    response.on('error', fail);
    response.on('close', () => {
      if (!settled && !response.complete) {
        fail(new AppError(502, 'upstream_aborted', '远程天气连接提前中断。'));
      }
    });

    if (decoder) {
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        rawBytes += chunk.length;
        if (rawBytes > maxBytes) {
          fail(tooLarge());
          return;
        }
        if (!decoder.write(chunk)) response.pause();
      });
      decoder.on('drain', () => {
        if (!settled) response.resume();
      });
      response.on('end', () => {
        if (!settled) decoder.end();
      });
      decoder.on('error', () => fail(new AppError(502, 'invalid_compressed_body', '压缩天气响应解压失败。')));
    }

    output.on('data', (chunk: Buffer) => {
      if (settled) return;
      decodedBytes += chunk.length;
      if (decodedBytes > maxBytes) {
        fail(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    output.on('end', () => {
      if (!decoder && !response.complete) {
        fail(new AppError(502, 'upstream_aborted', '远程天气连接提前中断。'));
        return;
      }
      succeed();
    });
  });
}

async function requestQWeatherPinned(
  verified: VerifiedPublicUrl,
  host: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<{ status: number; text: string }> {
  const { url, resolved } = verified;
  const pinnedLookup: LookupFunction = (requestedHost, lookupOptions, callback) => {
    const normalized = requestedHost.toLowerCase().replace(/\.$/u, '');
    if (normalized !== host) {
      callback(new AppError(403, 'dns_mismatch', '和风天气连接主机与已校验域名不匹配。'), '', 4);
      return;
    }
    if (lookupOptions.all) {
      callback(null, resolved.map((item) => ({ address: item.address, family: item.family })));
      return;
    }
    const chosen =
      lookupOptions.family === 4 || lookupOptions.family === 6
        ? resolved.find((item) => item.family === lookupOptions.family)
        : resolved[0];
    if (!chosen) {
      callback(new AppError(502, 'dns_family_mismatch', '未找到匹配协议族的已校验 IP 地址。'), '', 4);
      return;
    }
    callback(null, chosen.address, chosen.family);
  };

  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      const reason = signal.reason;
      const err = reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '请求超时或已取消。');
      req.destroy(err);
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    if (signal.aborted) {
      const reason = signal.reason;
      reject(reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '请求超时或已取消。'));
      return;
    }

    const req = httpsRequest({
      hostname: host,
      port: 443,
      path: `${url.pathname || '/'}${url.search}`,
      method: 'GET',
      agent: false,
      rejectUnauthorized: true,
      servername: host,
      lookup: pinnedLookup,
      headers: {
        Host: host,
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate, br',
        'User-Agent': BROWSER_USER_AGENT,
        'X-QW-Api-Key': apiKey,
        Connection: 'close',
      },
    });

    signal.addEventListener('abort', onAbort, { once: true });

    req.on('socket', (socket) => {
      socket.once('connect', () => {
        if (socket.remoteAddress && isBlockedIp(socket.remoteAddress)) {
          req.destroy(new AppError(403, 'blocked_ip', '和风天气实际连接命中受限 IP 地址。'));
        }
      });
    });

    req.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      reject(error instanceof AppError ? error : new AppError(502, 'qweather_fetch_failed', '无法连接和风天气接口。'));
    });

    req.on('response', (res) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) {
        res.destroy();
        return;
      }
      if (res.socket?.remoteAddress && isBlockedIp(res.socket.remoteAddress)) {
        settled = true;
        res.destroy();
        reject(new AppError(403, 'blocked_ip', '和风天气实际连接命中受限 IP 地址。'));
        return;
      }
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        settled = true;
        res.destroy();
        reject(new AppError(502, 'qweather_redirect_blocked', '为防止 API Key 泄漏，禁止和风天气接口重定向。'));
        return;
      }
      void readBoundedNodeStream(res, WEATHER_MAX_BYTES, signal).then(
        (bytes) => {
          if (settled) return;
          settled = true;
          resolve({ status, text: new TextDecoder('utf-8').decode(bytes) });
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        },
      );
    });

    req.end();
  });
}

/**
 * Fetches QWeather JSON over HTTPS strictly locked to the validated host, never
 * following redirects so `X-QW-Api-Key` can never leak across redirect hops.
 */
async function fetchQWeatherJson(
  credentials: QWeatherCredentials,
  pathAndQuery: string,
  options: WeatherNetworkOptions,
): Promise<Record<string, unknown>> {
  const host = normalizeQWeatherHost(credentials.host);
  const targetUrl = `https://${host}${pathAndQuery}`;
  const timeoutMs = Math.min(30_000, Math.max(50, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)));

  const controller = new AbortController();
  const timeoutError = new AppError(504, 'fetch_timeout', '和风天气请求超时。');
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof AppError
        ? externalSignal.reason
        : new AppError(499, 'fetch_aborted', '和风天气请求已取消。'),
    );
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const verified = await assertPublicUrl(targetUrl, {
      allowHttp: false,
      allowedHosts: new Set([host]),
      lookupFn: options.lookupFn,
      signal: controller.signal,
    });

    let status: number;
    let text: string;
    if (options.fetchFn) {
      let response: Response;
      try {
        response = await options.fetchFn(verified.url, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          headers: {
            Accept: 'application/json',
            'User-Agent': BROWSER_USER_AGENT,
            'X-QW-Api-Key': credentials.apiKey,
          },
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(502, 'qweather_fetch_failed', '无法连接和风天气接口。');
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(502, 'qweather_redirect_blocked', '为防止 API Key 泄漏，禁止和风天气接口重定向。');
      }
      status = response.status;
      if (!response.body) {
        text = '';
      } else {
        const buffer = await readResponseBody(
          response.body,
          WEATHER_MAX_BYTES,
          () => new AppError(413, 'response_too_large', '天气响应体积超过安全上限。'),
        );
        text = new TextDecoder('utf-8').decode(buffer);
      }
    } else {
      const result = await requestQWeatherPinned(verified, host, credentials.apiKey, controller.signal);
      status = result.status;
      text = result.text;
    }

    if (status < 200 || status >= 300) {
      throw new AppError(502, 'qweather_http_error', `和风天气返回异常状态码（${status}）。`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AppError(502, 'weather_invalid_json', '和风天气返回了无法解析的 JSON。');
    }
    const obj = asObject(parsed);
    if (!obj) {
      throw new AppError(502, 'weather_invalid_payload', '和风天气响应结构异常。');
    }
    if (typeof obj.code === 'string' && obj.code !== '200') {
      throw new AppError(502, 'qweather_api_error', `和风天气业务错误（code=${obj.code}）。`);
    }
    return obj;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function resolveQWeatherCredentials(
  qweatherHost: string | undefined,
  options: WeatherNetworkOptions,
): Promise<QWeatherCredentials> {
  const stored = options.qweatherCredentials ?? (await options.secretsStore?.getCredentials() ?? null);
  if (!stored) {
    throw new AppError(400, 'qweather_not_configured', '尚未配置和风天气 API Key，请在天气设置中保存密钥。');
  }
  const host = qweatherHost?.trim() ? normalizeQWeatherHost(qweatherHost) : normalizeQWeatherHost(stored.host);
  return { host, apiKey: stored.apiKey };
}

async function searchOpenMeteoCandidates(
  query: string,
  limit: number,
  options: WeatherNetworkOptions,
): Promise<WeatherCandidate[]> {
  const coords = parseCoordinates(query);
  if (coords) {
    const id = `${coords.latitude.toFixed(4)},${coords.longitude.toFixed(4)}`;
    return [{
      id,
      name: `${coords.latitude.toFixed(2)}, ${coords.longitude.toFixed(2)}`,
      detail: '经纬度坐标',
      latitude: coords.latitude,
      longitude: coords.longitude,
    }];
  }

  const attempts = [query];
  const stripped = query.replace(/(?:特别行政区|市|区|县)$/u, '');
  if (stripped && stripped !== query) attempts.push(stripped);

  for (const term of attempts) {
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(term)}&count=${limit}&language=zh&format=json`;
    const payload = await fetchPublicJson(url, OPEN_METEO_GEO_HOSTS, options);
    const results = Array.isArray(payload.results) ? payload.results : [];
    if (results.length === 0) continue;

    const candidates: Array<{ item: WeatherCandidate; score: number }> = [];
    for (const raw of results) {
      const obj = asObject(raw);
      const name = typeof obj?.name === 'string' ? obj.name.trim() : '';
      const latitude = finiteNumber(obj?.latitude);
      const longitude = finiteNumber(obj?.longitude);
      if (!name || latitude === undefined || longitude === undefined) continue;
      if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) continue;
      const country = typeof obj?.country === 'string' ? obj.country.trim() : '';
      const countryCode = typeof obj?.country_code === 'string' ? obj.country_code.trim().toUpperCase() : '';
      const admin1 = typeof obj?.admin1 === 'string' ? obj.admin1.trim() : '';
      const admin2 = typeof obj?.admin2 === 'string' ? obj.admin2.trim() : '';
      const population = finiteNumber(obj?.population) ?? 0;
      const detailParts = [country, admin1, admin2].filter(Boolean);
      const detail = [...new Set(detailParts)].join(' · ');
      const score = (countryCode === 'CN' ? 1_000_000_000 : 0) + population;
      candidates.push({
        item: {
          id: `${latitude.toFixed(4)},${longitude.toFixed(4)}`,
          name,
          ...(detail ? { detail } : {}),
          latitude,
          longitude,
        },
        score,
      });
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score);
      return candidates.slice(0, limit).map((entry) => entry.item);
    }
  }
  return [];
}

async function searchQWeatherCandidates(
  query: string,
  limit: number,
  qweatherHost: string | undefined,
  options: WeatherNetworkOptions,
): Promise<WeatherCandidate[]> {
  const credentials = await resolveQWeatherCredentials(qweatherHost, options);
  const payload = await fetchQWeatherJson(
    credentials,
    `/geo/v2/city/lookup?location=${encodeURIComponent(query)}&number=${limit}&lang=zh`,
    options,
  );
  const locations = Array.isArray(payload.location) ? payload.location : [];
  const results: WeatherCandidate[] = [];
  for (const raw of locations) {
    const obj = asObject(raw);
    const id = typeof obj?.id === 'string' ? obj.id.trim() : '';
    const name = typeof obj?.name === 'string' ? obj.name.trim() : '';
    if (!id || !name) continue;
    const adm1 = typeof obj?.adm1 === 'string' ? obj.adm1.trim() : '';
    const adm2 = typeof obj?.adm2 === 'string' ? obj.adm2.trim() : '';
    const country = typeof obj?.country === 'string' ? obj.country.trim() : '';
    const detail = [...new Set([country, adm1, adm2].filter(Boolean))].join(' · ');
    const latitude = finiteNumber(obj?.lat);
    const longitude = finiteNumber(obj?.lon);
    results.push({
      id,
      name,
      ...(detail ? { detail } : {}),
      ...(latitude !== undefined && latitude >= -90 && latitude <= 90 ? { latitude } : {}),
      ...(longitude !== undefined && longitude >= -180 && longitude <= 180 ? { longitude } : {}),
    });
  }
  return results.slice(0, limit);
}

/**
 * Searches weather location candidates for `openmeteo`, `cma`, or `qweather`.
 */
export async function searchWeatherCandidates(
  input: SearchWeatherCandidatesInput,
  options: WeatherNetworkOptions = {},
): Promise<WeatherCandidate[]> {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) return [];
  if (query.length > 80) {
    throw new AppError(400, 'invalid_query', '城市搜索关键词过长。');
  }
  const limit = Math.min(10, Math.max(1, Math.floor(input.limit ?? 10)));

  if (input.provider === 'cma') {
    const stations = await searchCmaStations(query, {
      limit,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchFn: options.fetchFn,
      lookupFn: options.lookupFn,
    });
    return stations.map((station) => ({
      id: station.id,
      name: station.name,
      detail: station.detail,
    }));
  }

  if (input.provider === 'qweather') {
    return searchQWeatherCandidates(query, limit, input.qweatherHost, options);
  }

  return searchOpenMeteoCandidates(query, limit, options);
}

async function fetchOpenMeteoExtended(
  input: FetchExtendedWeatherInput,
  options: WeatherNetworkOptions,
): Promise<ExtendedWeatherForecast> {
  let name = input.resolved?.name ?? input.city.trim();
  let latitude = input.resolved?.latitude;
  let longitude = input.resolved?.longitude;

  if ((latitude === undefined || longitude === undefined) && input.resolved?.id) {
    const parsed = parseCoordinates(input.resolved.id);
    if (parsed) {
      latitude = parsed.latitude;
      longitude = parsed.longitude;
    }
  }
  if (latitude === undefined || longitude === undefined) {
    const candidates = await searchOpenMeteoCandidates(input.city.trim(), 1, options);
    const first = candidates[0];
    if (!first || first.latitude === undefined || first.longitude === undefined) {
      throw new AppError(404, 'weather_location_not_found', `未找到城市「${input.city.trim()}」。`);
    }
    name = first.name;
    latitude = first.latitude;
    longitude = first.longitude;
  }

  const unitParam = input.unit === 'f' ? 'fahrenheit' : 'celsius';
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,is_day` +
    `&hourly=temperature_2m,precipitation_probability,weather_code` +
    `&daily=sunrise,sunset,temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max` +
    `&forecast_days=5&temperature_unit=${unitParam}&wind_speed_unit=kmh&timezone=auto`;

  const aqiUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${latitude}&longitude=${longitude}` +
    `&current=european_aqi,us_aqi,pm2_5`;

  const [forecastPayload, aqiPayload] = await Promise.all([
    fetchPublicJson(forecastUrl, OPEN_METEO_FORECAST_HOSTS, options),
    input.includeAqi
      ? fetchPublicJson(aqiUrl, OPEN_METEO_AQI_HOSTS, options).catch(() => null)
      : Promise.resolve(null),
  ]);

  const current = asObject(forecastPayload.current);
  const currentTemp = finiteNumber(current?.temperature_2m);
  const weatherCode = finiteNumber(current?.weather_code);
  if (currentTemp === undefined || weatherCode === undefined) {
    throw new AppError(502, 'weather_invalid_payload', 'Open-Meteo 实况数据不完整。');
  }

  const windSpeedKmh = finiteNumber(current?.wind_speed_10m);
  const mapped = mapWmoCode(weatherCode, windSpeedKmh ?? 0);
  const feelsLike = finiteNumber(current?.apparent_temperature);
  const humidity = finiteNumber(current?.relative_humidity_2m);
  const windDirection = degreesToWindDirection(finiteNumber(current?.wind_direction_10m));
  const rawOffset = finiteNumber(forecastPayload.utc_offset_seconds);
  const utcOffsetSeconds =
    rawOffset !== undefined && rawOffset >= -50400 && rawOffset <= 50400 ? Math.round(rawOffset) : undefined;

  const dailyObj = asObject(forecastPayload.daily);
  const dailyDates = Array.isArray(dailyObj?.time) ? dailyObj.time : [];
  const dailyHighs = Array.isArray(dailyObj?.temperature_2m_max) ? dailyObj.temperature_2m_max : [];
  const dailyLows = Array.isArray(dailyObj?.temperature_2m_min) ? dailyObj.temperature_2m_min : [];
  const dailyCodes = Array.isArray(dailyObj?.weather_code) ? dailyObj.weather_code : [];
  const dailyPrecip = Array.isArray(dailyObj?.precipitation_probability_max) ? dailyObj.precipitation_probability_max : [];
  const dailySunrises = Array.isArray(dailyObj?.sunrise) ? dailyObj.sunrise : [];
  const dailySunsets = Array.isArray(dailyObj?.sunset) ? dailyObj.sunset : [];

  const daily: DailyWeatherPoint[] = [];
  const dayCount = Math.min(5, dailyDates.length);
  for (let i = 0; i < dayCount; i += 1) {
    const date = typeof dailyDates[i] === 'string' ? dailyDates[i].slice(0, 10) : '';
    const high = finiteNumber(dailyHighs[i]);
    const low = finiteNumber(dailyLows[i]);
    if (!date || high === undefined || low === undefined) continue;
    const dayMapped = mapWmoCode(finiteNumber(dailyCodes[i]) ?? weatherCode);
    const precip = finiteNumber(dailyPrecip[i]);
    const rise = parseClockMinute(typeof dailySunrises[i] === 'string' ? dailySunrises[i] : undefined);
    const set = parseClockMinute(typeof dailySunsets[i] === 'string' ? dailySunsets[i] : undefined);
    daily.push({
      date,
      high: Math.round(high * 10) / 10,
      low: Math.round(low * 10) / 10,
      condition: dayMapped.condition,
      label: dayMapped.label,
      ...(precip !== undefined ? { precipitationProbability: Math.round(precip) } : {}),
      ...(rise ? { sunrise: rise.label } : {}),
      ...(set ? { sunset: set.label } : {}),
    });
  }

  const hourlyObj = asObject(forecastPayload.hourly);
  const hourlyTimes = Array.isArray(hourlyObj?.time) ? hourlyObj.time : [];
  const hourlyTemps = Array.isArray(hourlyObj?.temperature_2m) ? hourlyObj.temperature_2m : [];
  const hourlyPrecips = Array.isArray(hourlyObj?.precipitation_probability) ? hourlyObj.precipitation_probability : [];
  const hourlyCodes = Array.isArray(hourlyObj?.weather_code) ? hourlyObj.weather_code : [];

  const hourly: HourlyWeatherPoint[] = [];
  for (let i = 0; i < Math.min(24, hourlyTimes.length); i += 1) {
    const time = typeof hourlyTimes[i] === 'string' ? hourlyTimes[i] : '';
    const temp = finiteNumber(hourlyTemps[i]);
    if (!time || temp === undefined) continue;
    const hMapped = mapWmoCode(finiteNumber(hourlyCodes[i]) ?? weatherCode);
    const precip = finiteNumber(hourlyPrecips[i]);
    hourly.push({
      time,
      temperature: Math.round(temp * 10) / 10,
      condition: hMapped.condition,
      label: hMapped.label,
      ...(precip !== undefined ? { precipitationProbability: Math.round(precip) } : {}),
    });
  }

  const sunrise = parseClockMinute(typeof dailySunrises[0] === 'string' ? dailySunrises[0] : undefined);
  const sunset = parseClockMinute(typeof dailySunsets[0] === 'string' ? dailySunsets[0] : undefined);

  const aqiCurrent = asObject(aqiPayload?.current);
  const aqi = finiteNumber(aqiCurrent?.us_aqi) ?? finiteNumber(aqiCurrent?.european_aqi);
  const pm25 = finiteNumber(aqiCurrent?.pm2_5);

  return {
    provider: 'openmeteo',
    city: name,
    condition: mapped.condition,
    label: mapped.label,
    temperature: Math.round(currentTemp * 10) / 10,
    ...(feelsLike !== undefined ? { feelsLike: Math.round(feelsLike * 10) / 10 } : {}),
    ...(daily[0] ? { high: daily[0].high, low: daily[0].low } : {}),
    ...(humidity !== undefined ? { humidity: Math.round(humidity) } : {}),
    ...(windSpeedKmh !== undefined ? { windSpeedKmh: Math.round(windSpeedKmh * 10) / 10 } : {}),
    ...(windDirection ? { windDirection } : {}),
    ...(aqi !== undefined ? { aqi: Math.round(aqi) } : {}),
    ...(pm25 !== undefined ? { pm25: Math.round(pm25 * 10) / 10 } : {}),
    unit: input.unit,
    isDay: current?.is_day !== 0,
    ...(sunrise ? { sunrise: sunrise.label, sunriseMinute: sunrise.minute } : {}),
    ...(sunset ? { sunset: sunset.label, sunsetMinute: sunset.minute } : {}),
    ...(utcOffsetSeconds !== undefined ? { utcOffsetSeconds } : {}),
    hourly,
    daily,
    fetchedAt: (options.now ?? Date.now)(),
  };
}

async function fetchCmaExtended(
  input: FetchExtendedWeatherInput,
  options: WeatherNetworkOptions,
): Promise<ExtendedWeatherForecast> {
  let stationId = input.resolved?.id && isValidCmaStationId(input.resolved.id) ? input.resolved.id : '';
  if (!stationId && isValidCmaStationId(input.city.trim())) {
    stationId = input.city.trim();
  }
  if (!stationId) {
    const stations = await searchCmaStations(input.city.trim(), {
      limit: 1,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchFn: options.fetchFn,
      lookupFn: options.lookupFn,
    });
    if (!stations[0]) {
      throw new AppError(404, 'weather_location_not_found', `未在中国气象局找到站点「${input.city.trim()}」。`);
    }
    stationId = stations[0].id;
  }

  const [{ weather }, viewPayload] = await Promise.all([
    fetchCmaWeather(stationId, {
      forceRefresh: input.force,
      cache: options.cmaCache,
      now: options.now,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchFn: options.fetchFn,
      lookupFn: options.lookupFn,
    }),
    fetchPublicJson(
      `https://weather.cma.cn/api/weather/view?stationid=${stationId}`,
      CMA_HOSTS,
      options,
      BROWSER_USER_AGENT,
    ).catch(() => null),
  ]);

  const viewData = asObject(viewPayload?.data);
  const rawDaily = Array.isArray(viewData?.daily) ? viewData.daily : [];
  const rawRise = Array.isArray(viewData?.rise) ? viewData.rise : [];
  const rawAlarms = Array.isArray(viewData?.alarm) ? viewData.alarm : [];

  const daily: DailyWeatherPoint[] = [];
  for (let i = 0; i < Math.min(5, rawDaily.length); i += 1) {
    const item = asObject(rawDaily[i]);
    const rawDate = typeof item?.date === 'string' ? item.date.replaceAll('/', '-').slice(0, 10) : '';
    const highC = finiteNumber(item?.high);
    const lowC = finiteNumber(item?.low);
    if (!rawDate || highC === undefined || lowC === undefined || Math.abs(highC) >= 999 || Math.abs(lowC) >= 999) {
      continue;
    }
    const text =
      (typeof item?.dayText === 'string' && item.dayText !== '9999' ? item.dayText : undefined) ??
      (typeof item?.nightText === 'string' && item.nightText !== '9999' ? item.nightText : undefined);
    const mapped = mapCmaWeatherText(text);
    daily.push({
      date: rawDate,
      high: toDisplayTemperature(Math.max(highC, lowC), input.unit),
      low: toDisplayTemperature(Math.min(highC, lowC), input.unit),
      condition: mapped.condition,
      label: mapped.label,
    });
  }

  const firstRise = asObject(rawRise[0]);
  const sunrise = parseClockMinute(typeof firstRise?.sunrise === 'string' ? firstRise.sunrise : undefined);
  const sunset = parseClockMinute(typeof firstRise?.sunset === 'string' ? firstRise.sunset : undefined);
  const firstAlarm = asObject(rawAlarms[0]);
  const alarm = typeof firstAlarm?.title === 'string' && firstAlarm.title.trim() ? firstAlarm.title.trim().slice(0, 120) : undefined;

  return {
    provider: 'cma',
    city: input.resolved?.name ?? weather.name,
    stationId: weather.stationId,
    condition: weather.condition,
    label: weather.weatherText,
    temperature: toDisplayTemperature(weather.temperature, input.unit),
    ...(weather.feelsLike !== undefined ? { feelsLike: toDisplayTemperature(weather.feelsLike, input.unit) } : {}),
    ...(weather.high !== undefined ? { high: toDisplayTemperature(weather.high, input.unit) } : {}),
    ...(weather.low !== undefined ? { low: toDisplayTemperature(weather.low, input.unit) } : {}),
    ...(weather.humidity !== undefined ? { humidity: weather.humidity } : {}),
    ...(weather.windSpeedMs !== undefined ? { windSpeedKmh: Math.round(weather.windSpeedMs * 3.6 * 10) / 10 } : {}),
    ...(weather.windDirection ? { windDirection: weather.windDirection } : {}),
    ...(weather.windScale ? { windScale: weather.windScale } : {}),
    unit: input.unit,
    isDay: true,
    ...(sunrise ? { sunrise: sunrise.label, sunriseMinute: sunrise.minute } : {}),
    ...(sunset ? { sunset: sunset.label, sunsetMinute: sunset.minute } : {}),
    utcOffsetSeconds: 8 * 3600,
    hourly: [],
    daily,
    ...(alarm ? { alarm } : {}),
    fetchedAt: weather.fetchedAt,
  };
}

async function fetchQWeatherExtended(
  input: FetchExtendedWeatherInput,
  options: WeatherNetworkOptions,
): Promise<ExtendedWeatherForecast> {
  const credentials = await resolveQWeatherCredentials(input.qweatherHost, options);
  let locationId = input.resolved?.id?.trim() ?? '';
  let name = input.resolved?.name?.trim() || input.city.trim();

  if (!locationId) {
    const candidates = await searchQWeatherCandidates(input.city.trim(), 1, input.qweatherHost, options);
    if (!candidates[0]) {
      throw new AppError(404, 'weather_location_not_found', `未在和风天气找到城市「${input.city.trim()}」。`);
    }
    locationId = candidates[0].id;
    name = candidates[0].name;
  }

  const encodedLoc = encodeURIComponent(locationId);
  const [nowPayload, dailyPayload, hourlyPayload] = await Promise.all([
    fetchQWeatherJson(credentials, `/v7/weather/now?location=${encodedLoc}&lang=zh`, options),
    fetchQWeatherJson(credentials, `/v7/weather/7d?location=${encodedLoc}&lang=zh`, options).catch(() => null),
    fetchQWeatherJson(credentials, `/v7/weather/24h?location=${encodedLoc}&lang=zh`, options).catch(() => null),
  ]);

  const nowObj = asObject(nowPayload.now);
  const tempC = finiteNumber(nowObj?.temp);
  if (tempC === undefined) {
    throw new AppError(502, 'weather_invalid_payload', '和风天气实况温度缺失。');
  }

  const feelsLikeC = finiteNumber(nowObj?.feelsLike);
  const humidity = finiteNumber(nowObj?.humidity);
  const windSpeedKmh = finiteNumber(nowObj?.windSpeed);
  const windDirection = typeof nowObj?.windDir === 'string' ? nowObj.windDir.trim() || undefined : undefined;
  const windScale = typeof nowObj?.windScale === 'string' ? `${nowObj.windScale.trim()}级` : undefined;
  const text = typeof nowObj?.text === 'string' ? nowObj.text.trim() : undefined;
  const mapped = mapCmaWeatherText(text, {
    windSpeedMs: windSpeedKmh !== undefined ? windSpeedKmh / 3.6 : undefined,
    windScale,
  });

  const dailyList = Array.isArray(dailyPayload?.daily) ? dailyPayload.daily : [];
  const daily: DailyWeatherPoint[] = [];
  for (let i = 0; i < Math.min(5, dailyList.length); i += 1) {
    const item = asObject(dailyList[i]);
    const date = typeof item?.fxDate === 'string' ? item.fxDate.slice(0, 10) : '';
    const highC = finiteNumber(item?.tempMax);
    const lowC = finiteNumber(item?.tempMin);
    if (!date || highC === undefined || lowC === undefined) continue;
    const dayMapped = mapCmaWeatherText(typeof item?.textDay === 'string' ? item.textDay : undefined);
    const rise = parseClockMinute(typeof item?.sunrise === 'string' ? item.sunrise : undefined);
    const set = parseClockMinute(typeof item?.sunset === 'string' ? item.sunset : undefined);
    daily.push({
      date,
      high: toDisplayTemperature(highC, input.unit),
      low: toDisplayTemperature(lowC, input.unit),
      condition: dayMapped.condition,
      label: dayMapped.label,
      ...(rise ? { sunrise: rise.label } : {}),
      ...(set ? { sunset: set.label } : {}),
    });
  }

  const hourlyList = Array.isArray(hourlyPayload?.hourly) ? hourlyPayload.hourly : [];
  const hourly: HourlyWeatherPoint[] = [];
  for (let i = 0; i < Math.min(24, hourlyList.length); i += 1) {
    const item = asObject(hourlyList[i]);
    const time = typeof item?.fxTime === 'string' ? item.fxTime : '';
    const hourTempC = finiteNumber(item?.temp);
    if (!time || hourTempC === undefined) continue;
    const hMapped = mapCmaWeatherText(typeof item?.text === 'string' ? item.text : undefined);
    const pop = finiteNumber(item?.pop);
    hourly.push({
      time,
      temperature: toDisplayTemperature(hourTempC, input.unit),
      condition: hMapped.condition,
      label: hMapped.label,
      ...(pop !== undefined ? { precipitationProbability: Math.round(pop) } : {}),
    });
  }

  const firstDay = asObject(dailyList[0]);
  const sunrise = parseClockMinute(typeof firstDay?.sunrise === 'string' ? firstDay.sunrise : undefined);
  const sunset = parseClockMinute(typeof firstDay?.sunset === 'string' ? firstDay.sunset : undefined);

  return {
    provider: 'qweather',
    city: name,
    stationId: locationId,
    condition: mapped.condition,
    label: mapped.label,
    temperature: toDisplayTemperature(tempC, input.unit),
    ...(feelsLikeC !== undefined ? { feelsLike: toDisplayTemperature(feelsLikeC, input.unit) } : {}),
    ...(daily[0] ? { high: daily[0].high, low: daily[0].low } : {}),
    ...(humidity !== undefined ? { humidity: Math.round(humidity) } : {}),
    ...(windSpeedKmh !== undefined ? { windSpeedKmh: Math.round(windSpeedKmh * 10) / 10 } : {}),
    ...(windDirection ? { windDirection } : {}),
    ...(windScale ? { windScale } : {}),
    unit: input.unit,
    isDay: true,
    ...(sunrise ? { sunrise: sunrise.label, sunriseMinute: sunrise.minute } : {}),
    ...(sunset ? { sunset: sunset.label, sunsetMinute: sunset.minute } : {}),
    utcOffsetSeconds: 8 * 3600,
    hourly,
    daily,
    fetchedAt: (options.now ?? Date.now)(),
  };
}

/**
 * Fetches extended live weather + forecast from `openmeteo`, `cma`, or `qweather`.
 */
export async function fetchExtendedWeather(
  input: FetchExtendedWeatherInput,
  options: WeatherNetworkOptions = {},
): Promise<ExtendedWeatherForecast> {
  if (!input.city.trim() && !input.resolved?.id) {
    throw new AppError(400, 'invalid_location', '请先提供城市名称或定位信息。');
  }
  if (input.provider === 'cma') return fetchCmaExtended(input, options);
  if (input.provider === 'qweather') return fetchQWeatherExtended(input, options);
  return fetchOpenMeteoExtended(input, options);
}

export function createWeatherProxy(secretsStore: WeatherSecretsStore, defaults: Omit<WeatherNetworkOptions, 'secretsStore'> = {}) {
  const mergedOptions = (override?: WeatherNetworkOptions): WeatherNetworkOptions => ({
    ...defaults,
    ...override,
    secretsStore,
  });
  return {
    search: (input: SearchWeatherCandidatesInput, override?: WeatherNetworkOptions) =>
      searchWeatherCandidates(input, mergedOptions(override)),
    forecast: (input: FetchExtendedWeatherInput, override?: WeatherNetworkOptions) =>
      fetchExtendedWeather(input, mergedOptions(override)),
  };
}
