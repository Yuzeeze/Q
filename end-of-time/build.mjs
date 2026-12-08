import { build, context } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');
const serve = process.argv.includes('--serve');

const options = {
  entryPoints: [path.join(root, 'src/main.js')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: !watch,
  write: false,
  legalComments: 'none',
  logLevel: 'warning',
};

async function emit(result) {
  const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const tpl = await readFile(path.join(root, 'src/index.html'), 'utf8');
  const html = tpl.replace('/*__APP_JS__*/', () => js);
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist/index.html'), html);
  console.log(`[build] dist/index.html  ${(html.length / 1024).toFixed(1)} kB`);
}

function startServer(port) {
  const server = http.createServer(async (req, res) => {
    try {
      const html = await readFile(path.join(root, 'dist/index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(err));
    }
  });
  let tries = 0;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && tries++ < 20) {
      server.listen(++port, '127.0.0.1');
    } else {
      console.error(err);
      process.exit(1);
    }
  });
  server.on('listening', () => console.log(`[serve] http://127.0.0.1:${server.address().port}/`));
  server.listen(port, '127.0.0.1');
  return server;
}

if (watch) {
  const ctx = await context({
    ...options,
    plugins: [
      {
        name: 'emit-html',
        setup(b) {
          b.onEnd((result) => {
            if (result.errors.length === 0) emit(result).catch((e) => console.error(e));
          });
        },
      },
    ],
  });
  await ctx.watch();
  if (serve) startServer(5173);
} else {
  const result = await build(options);
  await emit(result);
  if (serve) startServer(5173);
}
