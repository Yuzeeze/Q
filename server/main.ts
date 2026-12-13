import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';
import { createApp } from './app.ts';

const host = '127.0.0.1';
const projectDirectory = fileURLToPath(new URL('..', import.meta.url));
const dev = process.argv.includes('--dev');
const port = Number(process.env.MLW_PORT ?? (dev ? '5173' : '4173'));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MLW_PORT 必须是有效端口。');
const configuredDirectory = process.env.MLW_DATA_DIR;
if (configuredDirectory && !isAbsolute(configuredDirectory)) throw new Error('MLW_DATA_DIR 必须是绝对路径。');
const dataDirectory = configuredDirectory ?? resolve(projectDirectory, 'data');
const staticDirectory = resolve(projectDirectory, 'dist');

if (!dev) {
  await access(resolve(staticDirectory, 'index.html')).catch(() => {
    throw new Error('缺少构建产物。请先运行 npm run build 或直接运行 npm start。');
  });
}

const origin = 'http://' + host + ':' + port;
const app = createApp({
  dataDirectory,
  staticDirectory: dev ? undefined : staticDirectory,
  devOrigin: dev ? origin : undefined,
  pdfAssetDirectory: resolve(projectDirectory, 'node_modules', 'pdfjs-dist'),
});
const apiAddress = await app.listen({ host, port: dev ? 0 : port });
if (dev) {
  // 端口被占用时立即退出：第二实例一旦创建 Vite 就会写共享依赖缓存，触发运行中实例的 --watch 重启风暴。
  const { createServer: createProbe } = await import('node:net');
  const occupied = await new Promise<boolean>((resolve) => {
    const probe = createProbe();
    probe.once('error', () => resolve(true));
    probe.listen(port, host, () => probe.close(() => resolve(false)));
  });
  if (occupied) {
    console.log('My Learning Workspace · ' + origin + ' 已在运行，本次启动退出。');
    await app.close();
    // --watch 父进程在子进程退出后仍会等待文件变化并复活实例，需一并结束。
    if (process.execArgv.some((flag) => flag.startsWith('--watch-'))) process.kill(process.ppid);
    process.exit(0);
  }
  const { createServer } = await import('vite');
  try {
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
          // Custom rules replace Vite's defaults, so keep its sensitive-file patterns here.
          '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
          '**/data/**', '**/note-backups/**', '**/server/**', '**/tests/**', dataDirectory.replaceAll('\\', '/') + '/**',
          'workspace.json', 'roots.json', 'learning-workspace.json', 'workspace-share.mlwpack', '*.{bak,backup,log}',
          'PROJECT_STATE.md', 'Learning_Workspace_PRD_Codex.md',
        ] },
      },
    });
    await vite.listen();
  } catch (error) {
    await app.close();
    throw error;
  }
}
console.log('My Learning Workspace · ' + origin);
