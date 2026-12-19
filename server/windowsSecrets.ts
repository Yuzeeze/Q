import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { AppError } from './filesystem.ts';

export function transformKey(value: string, action: 'protect' | 'unprotect'): Promise<string> {
  if (process.platform !== 'win32') {
    throw new AppError(400, 'weather_secrets_unsupported', '本地凭据存储需要 Windows 用户账户加密。');
  }
  const scope = '[Security.Cryptography.DataProtectionScope]::CurrentUser';
  const load = "$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); ";
  const command = action === 'protect'
    ? `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([Console]::ReadLine()),$null,${scope}))`
    : `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::ReadLine()),$null,${scope}))`;
  return new Promise((resolve, reject) => {
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', load + command],
      { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error || !stdout.trim()) {
          reject(new AppError(500, 'weather_secret_protection_failed', '无法使用当前 Windows 账户保护或读取本地凭据。'));
        } else resolve(stdout.trim());
      });
    child.stdin?.on('error', () => {
      reject(new AppError(500, 'weather_secret_protection_failed', '无法使用当前 Windows 账户处理本地凭据。'));
    });
    child.stdin?.end(value + '\n');
  });
}
