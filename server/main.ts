import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access, readFile } from 'node:fs/promises';
import { SCHEMA_VERSION } from '../shared/workspace.ts';
import { createApp } from './app.ts';
import { acquireDataDirectoryLock, DataDirectoryLockError } from './dataDirectoryLock.ts';
import type { RuntimeMode } from './dataDirectoryLock.ts';

const host = '127.0.0.1';
const projectDirectory = fileURLToPath(new URL('..', import.meta.url));
const dev = process.argv.includes('--dev');
const desktopMode = process.env.MLW_DESKTOP_MODE === '1';
const rawPort = process.env.MLW_PORT ?? (desktopMode ? '0' : '5173');
const port = Number(rawPort);
if (!Number.isInteger(port) || port < (desktopMode ? 0 : 1) || port > 65535) {
  throw new Error('MLW_PORT 必须是有效端口。');
}
const configuredDirectory = process.env.MLW_DATA_DIR;
if (configuredDirectory && !isAbsolute(configuredDirectory)) throw new Error('MLW_DATA_DIR 必须是绝对路径。');
const dataDirectory = configuredDirectory ?? resolve(projectDirectory, 'data');
const staticDirectory = resolve(projectDirectory, 'dist');

// Read desktop session token once into closure memory and clear from env immediately
const desktopToken = process.env.MLW_DESKTOP_TOKEN || undefined;
if ('MLW_DESKTOP_TOKEN' in process.env) delete process.env.MLW_DESKTOP_TOKEN;

const pkgJson = JSON.parse(await readFile(resolve(projectDirectory, 'package.json'), 'utf8')) as { version?: string };
const appVersion = pkgJson.version ?? '0.1.0';
const runtimeMode: RuntimeMode = desktopMode ? 'desktop' : (dev ? 'dev' : 'web');

if (!dev) {
  await access(resolve(staticDirectory, 'index.html')).catch(() => {
    throw new Error('缺少构建产物。请先运行 npm run build 或直接运行 npm start。');
  });
}

let dataDirectoryLock: Awaited<ReturnType<typeof acquireDataDirectoryLock>>;
const defaultDataDir = resolve(projectDirectory, 'data');
const configuredLegacyPort = process.env.MLW_LEGACY_PROBE_PORT ? Number(process.env.MLW_LEGACY_PROBE_PORT) : undefined;
const legacyProbePort = configuredLegacyPort ?? (dataDirectory === defaultDataDir ? 5173 : undefined);
try {
  dataDirectoryLock = await acquireDataDirectoryLock(dataDirectory, {
    mode: runtimeMode,
    port,
    appVersion,
    schemaVersion: SCHEMA_VERSION,
    legacyProbePort,
  });
} catch (error) {
  if (error instanceof DataDirectoryLockError) {
    console.error(error.message);
    if (process.execArgv.some((flag) => flag.startsWith('--watch-'))) process.kill(process.ppid);
    process.exit(2);
  }
  throw error;
}

if (dataDirectoryLock.recoveredStaleLock) {
  console.warn('检测到上次异常退出遗留的数据锁，已自动恢复' + (dataDirectoryLock.backupPath ? '并备份至 ' + dataDirectoryLock.backupPath : '') + '。');
}

const origin = 'http://' + host + ':' + port;
const app = createApp({
  dataDirectory,
  staticDirectory: dev ? undefined : staticDirectory,
  devOrigin: dev ? origin : undefined,
  desktopToken,
  runtimeMode,
  appVersion,
  pdfAssetDirectory: resolve(projectDirectory, 'node_modules', 'pdfjs-dist'),
});

let viteServer: { close: () => Promise<void> } | null = null;
let shuttingDown = false;
async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await viteServer?.close().catch(() => undefined);
    await app.close().catch(() => undefined);
  } finally {
    await dataDirectoryLock.release().catch(() => undefined);
  }
  process.exit(exitCode);
}

process.once('SIGINT', () => { void shutdown(0); });
process.once('SIGTERM', () => { void shutdown(0); });

let apiAddress: string;
try {
  apiAddress = await app.listen({ host, port: dev ? 0 : port });
  const bound = app.server.address();
  const actualPort = bound && typeof bound === 'object' ? bound.port : port;
  await dataDirectoryLock.updatePort(dev ? port : actualPort);

  if (dev) {
    const { createServer: createProbe } = await import('node:net');
    const occupied = await new Promise<boolean>((resolveProbe) => {
      const probe = createProbe();
      probe.once('error', () => resolveProbe(true));
      probe.listen(port, host, () => probe.close(() => resolveProbe(false)));
    });
    if (occupied) {
      console.log('My Learning Workspace · ' + origin + ' 已在运行，本次启动退出。');
      await app.close();
      await dataDirectoryLock.release();
      if (process.execArgv.some((flag) => flag.startsWith('--watch-'))) process.kill(process.ppid);
      process.exit(0);
    }
    const { createServer } = await import('vite');
    const vite = await createServer({
      root: projectDirectory,
      server: {
        host, port, strictPort: true,
        proxy: {
          '/api': { target: apiAddress, changeOrigin: true },
          '/plugin-runtime': { target: apiAddress, changeOrigin: true },
          '/pdf-assets': { target: apiAddress, changeOrigin: true },
        },
        fs: { deny: [
          '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
          '**/data/**', '**/note-backups/**', '**/server/**', '**/tests/**', dataDirectory.replaceAll('\\', '/') + '/**',
          'workspace.json', 'roots.json', 'learning-workspace.json', 'workspace-share.mlwpack', '*.{bak,backup,log}',
          'PROJECT_STATE.md', 'Learning_Workspace_PRD_Codex.md',
        ] },
      },
    });
    viteServer = vite;
    await vite.listen();
  }
} catch (error) {
  await app.close().catch(() => undefined);
  await dataDirectoryLock.release().catch(() => undefined);
  throw error;
}

if (desktopMode) {
  console.log('MLW_READY_URL=' + apiAddress);
} else {
  console.log('My Learning Workspace · ' + (dev ? origin : apiAddress));
}
