import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError, atomicWrite, hasCode, withWriteLock } from './filesystem.ts';
import { stringifyJson } from './store.ts';

const QWEATHER_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:qweatherapi\.com|qweather\.com)$/u;
const QWEATHER_KEY_RE = /^[A-Za-z0-9._~+/-]{8,256}$/u;

export interface QWeatherCredentials {
  host: string;
  apiKey: string;
}

export interface WeatherSecretStatus {
  configured: boolean;
  host: string;
}

const storedSecretsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  qweather: z.strictObject({
    host: z.string().min(1).max(120).regex(QWEATHER_HOST_RE),
    apiKey: z.string().min(8).max(256).regex(QWEATHER_KEY_RE),
  }),
});

/**
 * Validates and normalizes a QWeather API host. Rejects schemes, paths, ports,
 * credentials, and any domain outside `*.qweatherapi.com` / `*.qweather.com`.
 */
export function normalizeQWeatherHost(raw: string): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'invalid_qweather_host', '和风天气 Host 必须是非空域名。');
  }
  const trimmed = raw.trim().toLowerCase();
  const withoutTrailingDot = trimmed.endsWith('.') && !trimmed.endsWith('..')
    ? trimmed.slice(0, -1)
    : trimmed;
  if (
    !withoutTrailingDot ||
    withoutTrailingDot.length > 120 ||
    withoutTrailingDot.includes('://') ||
    withoutTrailingDot.includes('/') ||
    withoutTrailingDot.includes(':') ||
    withoutTrailingDot.includes('@') ||
    !QWEATHER_HOST_RE.test(withoutTrailingDot)
  ) {
    throw new AppError(
      400,
      'invalid_qweather_host',
      '和风天气 Host 必须是纯域名且位于 *.qweatherapi.com 或 *.qweather.com 下。',
    );
  }
  return withoutTrailingDot;
}

export function validateQWeatherApiKey(raw: string): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'invalid_qweather_key', '和风天气 API Key 无效。');
  }
  const trimmed = raw.trim();
  if (!QWEATHER_KEY_RE.test(trimmed)) {
    throw new AppError(400, 'invalid_qweather_key', '和风天气 API Key 长度需在 8–256 位且仅含可见安全字符。');
  }
  return trimmed;
}

export interface WeatherSecretsStore {
  getStatus(): Promise<WeatherSecretStatus>;
  getCredentials(): Promise<QWeatherCredentials | null>;
  save(input: { host: string; apiKey: string }): Promise<WeatherSecretStatus>;
  clear(): Promise<WeatherSecretStatus>;
}

/**
 * Persists QWeather credentials in `<dataDirectory>/weather-secrets.json` with
 * atomic locking and `0o600` file permissions. Never exposes plaintext keys via `getStatus()`.
 */
export function createWeatherSecretsStore(dataDirectory: string): WeatherSecretsStore {
  const primary = join(dataDirectory, 'weather-secrets.json');
  const lock = join(dataDirectory, 'weather-secrets.lock');

  async function readStored(): Promise<QWeatherCredentials | null> {
    const raw = await readFile(primary, 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (raw === null) return null;
    try {
      const parsed = storedSecretsSchema.parse(JSON.parse(raw));
      return {
        host: parsed.qweather.host,
        apiKey: parsed.qweather.apiKey,
      };
    } catch {
      throw new AppError(500, 'corrupt_weather_secrets', 'weather-secrets.json 格式损坏，请清除并重新配置密钥。');
    }
  }

  async function getStatus(): Promise<WeatherSecretStatus> {
    const stored = await readStored();
    if (!stored) return { configured: false, host: '' };
    return { configured: true, host: stored.host };
  }

  async function getCredentials(): Promise<QWeatherCredentials | null> {
    return readStored();
  }

  async function save(input: { host: string; apiKey: string }): Promise<WeatherSecretStatus> {
    const host = normalizeQWeatherHost(input.host);
    const apiKey = validateQWeatherApiKey(input.apiKey);
    await withWriteLock(lock, async () => {
      const payload = storedSecretsSchema.parse({
        schemaVersion: 1,
        qweather: { host, apiKey },
      });
      await atomicWrite(primary, stringifyJson(payload), 0o600);
    });
    return { configured: true, host };
  }

  async function clear(): Promise<WeatherSecretStatus> {
    await withWriteLock(lock, async () => {
      await rm(primary, { force: true });
    });
    return { configured: false, host: '' };
  }

  return { getStatus, getCredentials, save, clear };
}
