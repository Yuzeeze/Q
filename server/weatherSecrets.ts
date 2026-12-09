import { readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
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

const hostSchema = z.string().min(1).max(120).regex(QWEATHER_HOST_RE);
const legacySecretsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  qweather: z.strictObject({
    host: hostSchema,
    apiKey: z.string().min(8).max(256).regex(QWEATHER_KEY_RE),
  }),
});
const encryptedSecretsSchema = z.strictObject({
  schemaVersion: z.literal(2),
  qweather: z.strictObject({ host: hostSchema, protectedKey: z.base64().min(1).max(4096) }),
});
const storedSecretsSchema = z.discriminatedUnion('schemaVersion', [legacySecretsSchema, encryptedSecretsSchema]);

function transformKey(value: string, action: 'protect' | 'unprotect'): Promise<string> {
  if (process.platform !== 'win32') {
    throw new AppError(400, 'weather_secrets_unsupported', '和风天气密钥存储需要 Windows 用户账户加密。');
  }
  const scope = '[Security.Cryptography.DataProtectionScope]::CurrentUser';
  const load = "$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); ";
  const command = action === 'protect'
    ? `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([Console]::ReadLine()),$null,${scope}))`
    : `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::ReadLine()),$null,${scope}))`;
  return new Promise((resolve, reject) => {
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', load + command],
      { windowsHide: true, timeout: 8000, maxBuffer: 16 * 1024 }, (error, stdout) => {
        if (error || !stdout.trim()) {
          reject(new AppError(500, 'weather_secret_protection_failed', '无法使用当前 Windows 账户保护或读取和风天气密钥。'));
        } else resolve(stdout.trim());
      });
    child.stdin?.on('error', () => {
      reject(new AppError(500, 'weather_secret_protection_failed', '无法使用当前 Windows 账户处理和风天气密钥。'));
    });
    child.stdin?.end(value + '\n');
  });
}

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
 * Persists QWeather credentials with Windows CurrentUser encryption and atomic locking.
 */
export function createWeatherSecretsStore(dataDirectory: string): WeatherSecretsStore {
  const primary = join(dataDirectory, 'weather-secrets.json');
  const lock = join(dataDirectory, 'weather-secrets.lock');

  async function readStored(): Promise<z.infer<typeof storedSecretsSchema> | null> {
    const raw = await readFile(primary, 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (raw === null) return null;
    try {
      return storedSecretsSchema.parse(JSON.parse(raw));
    } catch {
      throw new AppError(500, 'corrupt_weather_secrets', 'weather-secrets.json 格式损坏，请清除并重新配置密钥。');
    }
  }

  async function getStatus(): Promise<WeatherSecretStatus> {
    const stored = await readStored();
    if (!stored) return { configured: false, host: '' };
    return { configured: true, host: stored.qweather.host };
  }

  async function getCredentials(): Promise<QWeatherCredentials | null> {
    let stored = await readStored();
    if (stored?.schemaVersion === 1) {
      stored = await withWriteLock(lock, async () => {
        const current = await readStored();
        if (current?.schemaVersion !== 1) return current;
        const { host, apiKey } = current.qweather;
        return storeEncrypted(host, apiKey);
      });
    }
    if (!stored) return null;
    const { host, protectedKey } = stored.qweather;
    return { host, apiKey: validateQWeatherApiKey(await transformKey(protectedKey, 'unprotect')) };
  }

  async function storeEncrypted(host: string, apiKey: string) {
    const protectedKey = await transformKey(apiKey, 'protect');
    const payload = encryptedSecretsSchema.parse({ schemaVersion: 2, qweather: { host, protectedKey } });
    await atomicWrite(primary, stringifyJson(payload), 0o600);
    return payload;
  }

  async function save(input: { host: string; apiKey: string }): Promise<WeatherSecretStatus> {
    const host = normalizeQWeatherHost(input.host);
    const apiKey = validateQWeatherApiKey(input.apiKey);
    await withWriteLock(lock, () => storeEncrypted(host, apiKey));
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
