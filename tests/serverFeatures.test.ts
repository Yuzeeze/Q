import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AppError } from '../server/filesystem.ts';
import { createApp } from '../server/app.ts';
import { createLocalPluginScanner } from '../server/localPlugins.ts';
import { createMarkdownTaskService } from '../server/markdownTasks.ts';
import { createRootStore } from '../server/roots.ts';
import { MAX_RSS_STATE_IDS, createRssStateStore } from '../server/rssState.ts';
import { createSearchIndexService } from '../server/searchIndex.ts';
import type { DnsLookupFn } from '../server/ssrfGuard.ts';
import { createVaultStatsService } from '../server/vaultStats.ts';
import { createWeatherProxy } from '../server/weatherProxy.ts';
import { createWeatherSecretsStore, normalizeQWeatherHost } from '../server/weatherSecrets.ts';

const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

test('RSS routes use a shared policy, persist reading state, serve raster images, and clip without overwriting', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const host = '127.0.0.1:5560';
    const headers = { host, origin: 'http://' + host, 'content-type': 'application/json' };
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
    const remote: typeof fetch = async (input) => {
      const url = new URL(input.toString());
      if (url.hostname === 'middle.example.net') return new Response(null, { status: 302, headers: { location: 'https://feed.example.net/final' } });
      if (url.pathname === '/feed') return new Response(null, { status: 302, headers: { location: 'https://middle.example.net/hop' } });
      if (url.pathname === '/image') return new Response(image, { headers: { 'content-type': 'image/png' } });
      if (url.pathname === '/page') return new Response('<article><p>Full article</p></article>');
      return new Response('<rss version="2.0"><channel><title>Demo RSS</title><item><title>CON</title><link>https://feed.example.net/page</link><description>&lt;p&gt;Body&lt;/p&gt;</description></item></channel></rss>');
    };
    const app = createApp({ dataDirectory: dataDir, hostForTests: host, rssNetwork: { fetchFn: remote, lookupFn: publicLookup } });
    await createRootStore(dataDir).grant({ id: 'notes', label: 'Notes', directory: rootDir, writable: true });
    try {
      const fetchFeed = () => app.inject({ method: 'POST', url: '/api/rss/fetch', headers, payload: { url: 'https://feed.example.net/feed' } });
      const loaded = await fetchFeed();
      assert.equal(loaded.statusCode, 200);
      const item = loaded.json().entries[0];
      assert.equal(item.markdown.trim(), 'Body');
      assert.equal((await fetchFeed()).json().cached, true);
      const saved = await app.inject({ method: 'PUT', url: '/api/rss/state', headers, payload: { markRead: [item.id], starIds: [item.id] } });
      assert.deepEqual(saved.json(), { readIds: [item.id], starredIds: [item.id] });
      const raster = await app.inject({ url: '/api/rss/image?url=https%3A%2F%2Ffeed.example.net%2Fimage', headers: { host } });
      assert.equal(raster.statusCode, 200);
      assert.deepEqual(raster.rawPayload, image);
      const article = { title: item.title, url: item.url, markdown: item.markdown };
      const clip = () => app.inject({ method: 'POST', url: '/api/rss/clip', headers, payload: { rootId: 'notes', folder: '', article, fetchFullPage: true } });
      const first = await clip();
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().location.path, '_CON.md');
      assert.match(await readFile(join(rootDir, '_CON.md'), 'utf8'), /Full article/u);
      assert.equal((await clip()).json().location.path, '_CON (2).md');
      const { revision, workspace } = (await app.inject({ url: '/api/workspace', headers: { host } })).json();
      const blocked = await app.inject({ method: 'PUT', url: '/api/workspace', headers,
        payload: { revision, workspace: { ...workspace, home: { ...workspace.home, rssPolicy: { allowedHosts: ['feed.example.net'] } } } } });
      assert.equal(blocked.statusCode, 200);
      assert.equal((await fetchFeed()).statusCode, 403);
      assert.equal((await app.inject({ url: '/api/rss/image?url=https%3A%2F%2Fother.example.net%2Fimage', headers: { host } })).statusCode, 403);
    } finally { await app.close(); }
  });
});

test('wallpaper route serves only bounded raster images from authorized directories', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(rootDir, 'wallpaper.png'), png);
    await writeFile(join(rootDir, 'fake.png'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(8193, 16);
    await writeFile(join(rootDir, 'oversized.png'), oversized);
    await createRootStore(dataDir).grant({ id: 'images', label: 'Images', directory: rootDir, writable: false });
    const host = '127.0.0.1:5560';
    const app = createApp({ dataDirectory: dataDir, hostForTests: host });
    try {
      const load = (path: string, rootId = 'images') => app.inject({ url: '/api/image?' + new URLSearchParams({ path, rootId }), headers: { host } });
      const valid = await load('wallpaper.png');
      assert.equal(valid.statusCode, 200);
      assert.match(String(valid.headers['content-type']), /^image\/png/u);
      assert.equal(valid.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(valid.rawPayload, png);
      assert.equal((await load('fake.png')).statusCode, 415);
      assert.equal((await load('oversized.png')).statusCode, 413);
      assert.equal((await load('wallpaper.png', 'ungranted')).statusCode, 403);
      assert.equal((await load('../wallpaper.png')).statusCode, 400);
    } finally { await app.close(); }
  });
});

test('vault routes read scoped metrics and match anniversary frontmatter within a bounded header', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    await mkdir(join(rootDir, 'excluded'));
    await writeFile(join(rootDir, 'frontmatter.md'), '\ufeff---\r\ncreated: "2024-12-09"\r\n---\r\n#tag test');
    await writeFile(join(rootDir, '2025-12-09 filename.md'), 'text');
    await writeFile(join(rootDir, 'body.md'), 'Body\n---\ndate: 2023-12-09\n---\n');
    await writeFile(join(rootDir, 'excluded', '2023-12-09 private.md'), 'excluded');
    await createRootStore(dataDir).grant({ id: 'vault', label: 'Vault', directory: rootDir, writable: false });
    const host = '127.0.0.1:5560';
    const app = createApp({ dataDirectory: dataDir, hostForTests: host });
    try {
      const search = '&rootId=vault&exclude=excluded';
      const stats = await app.inject({ url: '/api/vault/stats?' + search.slice(1), headers: { host } });
      assert.equal(stats.statusCode, 200);
      assert.equal(stats.json().markdownCount, 3);
      assert.equal(stats.json().tagCount, 1);
      const matches = await app.inject({ url: '/api/vault/onthisday?today=2026-12-09' + search, headers: { host } });
      assert.equal(matches.statusCode, 200);
      assert.deepEqual(matches.json().files.map(({ path }: { path: string }) => path), ['2025-12-09 filename.md', 'frontmatter.md']);
      const filenameOnly = await app.inject({ url: '/api/vault/onthisday?today=2026-12-09&frontmatter=false' + search, headers: { host } });
      assert.equal(filenameOnly.json().files.length, 1);
    } finally {
      await app.close();
    }
  });
});

test('Markdown task routes enforce origin and version guards and preserve the source bytes', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const path = join(rootDir, 'tasks.md');
    const before = '\ufeff- [ ] First 📚\r\n- [ ] Second\n';
    await writeFile(path, before, 'utf8');
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'tasks', label: 'Tasks', directory: rootDir, writable: true });
    const host = '127.0.0.1:5555';
    const app = createApp({ dataDirectory: dataDir, hostForTests: host });
    try {
      const headers = { host, origin: 'http://' + host, 'content-type': 'application/json' };
      const get = await app.inject({ url: '/api/markdown-tasks?rootId=tasks', headers: { host } });
      assert.equal(get.statusCode, 200);
      const [task] = get.json().tasks;
      assert.ok(task.lineHash);
      const guard = { rootId: 'tasks', path: 'tasks.md', line: task.line, fileVersion: task.fileVersion, lineHash: task.lineHash };
      const toggle = '/api/markdown-tasks/toggle';
      assert.equal((await app.inject({ method: 'POST', url: toggle, headers: { ...headers, origin: 'https://example.org' },
        payload: { ...guard, status: 'done' } })).statusCode, 403);
      assert.equal((await app.inject({ method: 'POST', url: toggle, headers,
        payload: { ...guard, lineHash: undefined, status: 'done' } })).statusCode, 400);
      const result = await app.inject({ method: 'POST', url: toggle, headers, payload: { ...guard, status: 'done' } });
      assert.equal(result.statusCode, 200);
      assert.equal(await readFile(path, 'utf8'), before.replace('[ ] First', '[x] First'));
      const rename = '/api/markdown-tasks/rename';
      assert.equal((await app.inject({ method: 'POST', url: rename, headers, payload: { ...guard, title: 'stale' } })).statusCode, 409);
      assert.equal((await app.inject({ method: 'POST', url: rename, headers, payload: { ...guard, title: 'one\ntwo' } })).statusCode, 400);
      const state = result.json();
      assert.equal((await app.inject({ method: 'POST', url: rename, headers,
        payload: { ...guard, fileVersion: state.fileVersion, lineHash: state.lineHash, title: 'Updated' } })).statusCode, 200);
      const create = await app.inject({ method: 'POST', url: '/api/markdown-tasks/create', headers,
        payload: { rootId: 'tasks', path: 'inbox.md', title: 'New', dueAt: '2026-12-09' } });
      assert.equal(create.statusCode, 200);
      assert.equal(create.json().task.title, 'New');
    } finally {
      await app.close();
    }
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function withTempWorkspace<T>(run: (dirs: { base: string; dataDir: string; rootDir: string }) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'mlw-features-'));
  const dataDir = join(base, 'data');
  const rootDir = join(base, 'vault');
  await mkdir(dataDir, { recursive: true });
  await mkdir(rootDir, { recursive: true });
  try {
    return await run({ base, dataDir, rootDir });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('weather routes require same-origin writes, validate inputs, and reject credential host overrides', async () => {
  await withTempWorkspace(async ({ dataDir }) => {
    const host = '127.0.0.1:5555';
    const app = createApp({ dataDirectory: dataDir, hostForTests: host });
    const headers = { host, origin: 'http://' + host, 'content-type': 'application/json' };
    try {
      assert.deepEqual((await app.inject({ url: '/api/weather/secret', headers: { host } })).json(), { configured: false, host: '' });
      assert.equal((await app.inject({ method: 'PUT', url: '/api/weather/secret', headers: { ...headers, origin: 'https://example.org' },
        payload: { host: 'abc.qweatherapi.com', apiKey: 'dummy_token' } })).statusCode, 403);
      const rejected = await app.inject({ method: 'POST', url: '/api/weather/forecast', headers,
        payload: { provider: 'qweather', city: '南京', unit: 'c', qweatherHost: 'abc.qweatherapi.com' } });
      assert.equal(rejected.statusCode, 400);
      const missing = await app.inject({ method: 'POST', url: '/api/weather/search', headers, payload: { provider: 'qweather', query: '南京' } });
      assert.equal(missing.json().code, 'qweather_not_configured');
      assert.ok((await app.inject({ method: 'DELETE', url: '/api/weather/secret', headers, payload: {} })).statusCode === 200);
    } finally {
      await app.close();
    }
  });
});

test('weatherSecrets stores QWeather credentials safely, validates host, and never leaks plaintext key', async () => {
  await withTempWorkspace(async ({ dataDir }) => {
    const store = createWeatherSecretsStore(dataDir);

    assert.deepEqual(await store.getStatus(), { configured: false, host: '' });
    assert.equal(await store.getCredentials(), null);

    // Host validation rejects protocols, paths, ports, and non-QWeather domains
    for (const badHost of [
      '',
      'https://abc.qweatherapi.com',
      'abc.qweatherapi.com/v7',
      'abc.qweatherapi.com:443',
      'user@abc.qweatherapi.com',
      'evil.example.com',
      'qweatherapi.com.evil.com',
      '127.0.0.1',
    ]) {
      assert.throws(() => normalizeQWeatherHost(badHost), (err: unknown) =>
        err instanceof AppError && err.code === 'invalid_qweather_host');
    }
    assert.equal(normalizeQWeatherHost('  ABC.QWeatherApi.com. '), 'abc.qweatherapi.com');

    // Invalid key (too short / CRLF injection) rejected
    await assert.rejects(
      () => store.save({ host: 'devapi.qweather.com', apiKey: 'short' }),
      (err: unknown) => err instanceof AppError && err.code === 'invalid_qweather_key',
    );
    await assert.rejects(
      () => store.save({ host: 'devapi.qweather.com', apiKey: 'validkey1234\r\nX-Injected: 1' }),
      (err: unknown) => err instanceof AppError && err.code === 'invalid_qweather_key',
    );
    if (process.platform !== 'win32') {
      await assert.rejects(() => store.save({ host: 'my-host.qweatherapi.com', apiKey: 'qw_secret_token_9876543210' }),
        (error: unknown) => error instanceof AppError && error.code === 'weather_secrets_unsupported');
      return;
    }

    const savedStatus = await store.save({
      host: 'MY-Host.qweatherapi.com',
      apiKey: 'qw_secret_token_9876543210',
    });
    assert.deepEqual(savedStatus, { configured: true, host: 'my-host.qweatherapi.com' });
    assert.equal(JSON.stringify(savedStatus).includes('qw_secret_token'), false);
    const disk = await readFile(join(dataDir, 'weather-secrets.json'), 'utf8');
    assert.equal(JSON.parse(disk).schemaVersion, 2);
    assert.equal(disk.includes('qw_secret_token'), false);

    const status = await store.getStatus();
    assert.deepEqual(status, { configured: true, host: 'my-host.qweatherapi.com' });
    assert.equal(JSON.stringify(status).includes('qw_secret_token'), false);

    const creds = await store.getCredentials();
    assert.deepEqual(creds, { host: 'my-host.qweatherapi.com', apiKey: 'qw_secret_token_9876543210' });

    assert.deepEqual(await store.clear(), { configured: false, host: '' });
    assert.equal(await store.getCredentials(), null);
  });
});

test('weatherProxy supports Open-Meteo (5-day + hourly + AQI), CMA, and QWeather without leaking key on redirects', async () => {
  await withTempWorkspace(async ({ dataDir }) => {
    const secrets = createWeatherSecretsStore(dataDir);

    const seenQWeatherKeys: Array<{ host: string; key: string | undefined }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = init?.headers as Record<string, string> | undefined;

      if (url.hostname === 'geocoding-api.open-meteo.com') {
        return jsonResponse({
          results: [
            { name: 'Shanghai', latitude: 31.23, longitude: 121.47, country: 'China', country_code: 'CN', admin1: '上海', population: 24000000 },
            { name: 'Shanghai', latitude: 38.0, longitude: -77.0, country: 'USA', country_code: 'US', admin1: 'Virginia', population: 100 },
          ],
        });
      }
      if (url.hostname === 'api.open-meteo.com') {
        return jsonResponse({
          utc_offset_seconds: 28800,
          current: {
            temperature_2m: 20.4,
            apparent_temperature: 19.6,
            relative_humidity_2m: 58,
            weather_code: 2,
            wind_speed_10m: 14.2,
            wind_direction_10m: 90,
            is_day: 1,
          },
          hourly: {
            time: ['2026-12-08T14:00', '2026-12-08T15:00'],
            temperature_2m: [20.4, 21.1],
            precipitation_probability: [10, 25],
            weather_code: [2, 61],
          },
          daily: {
            time: ['2026-12-08', '2026-12-09'],
            temperature_2m_max: [22.0, 18.5],
            temperature_2m_min: [12.0, 10.0],
            weather_code: [2, 61],
            precipitation_probability_max: [20, 80],
            sunrise: ['2026-12-08T06:42', '2026-12-09T06:43'],
            sunset: ['2026-12-08T16:53', '2026-12-09T16:53'],
          },
        });
      }
      if (url.hostname === 'air-quality-api.open-meteo.com') {
        return jsonResponse({
          current: { us_aqi: 42, pm2_5: 11.4 },
        });
      }
      if (url.hostname === 'weather.cma.cn') {
        if (url.pathname === '/api/autocomplete') {
          return jsonResponse({ code: 0, data: ['58445|安吉|Anji|中国|浙江|湖州'] });
        }
        if (url.pathname === '/api/now/58445') {
          return jsonResponse({
            code: 0,
            data: {
              location: { id: '58445', name: '安吉' },
              now: { temperature: 10, feelst: 9, humidity: 70, windSpeed: 2.5, windDirection: '东风', windScale: '2级' },
            },
          });
        }
        if (url.pathname === '/api/weather/view') {
          return jsonResponse({
            code: 0,
            data: {
              location: { id: '58445', name: '安吉' },
              daily: [{ date: '2026/12/08', high: 15, low: 5, dayText: '晴' }],
              rise: [{ sunrise: '06:51', sunset: '17:01' }],
              alarm: [{ title: '大风蓝色预警' }],
            },
          });
        }
      }
      if (url.hostname === 'abc.qweatherapi.com') {
        seenQWeatherKeys.push({ host: url.hostname, key: headers?.['X-QW-Api-Key'] });
        assert.equal(init?.redirect, 'manual');
        if (url.pathname === '/geo/v2/city/lookup') {
          return jsonResponse({
            code: '200',
            location: [{ id: '101190101', name: '南京', adm1: '江苏省', adm2: '南京市', country: '中国', lat: '32.06', lon: '118.79' }],
          });
        }
        if (url.pathname === '/v7/weather/now') {
          return jsonResponse({
            code: '200',
            now: { temp: '15', feelsLike: '14', humidity: '60', windSpeed: '12', windDir: '北风', windScale: '3', text: '小雨' },
          });
        }
        if (url.pathname === '/v7/weather/7d') {
          return jsonResponse({
            code: '200',
            daily: [{ fxDate: '2026-12-08', tempMax: '18', tempMin: '8', textDay: '小雨', sunrise: '06:50', sunset: '17:02' }],
          });
        }
        if (url.pathname === '/v7/weather/24h') {
          return jsonResponse({
            code: '200',
            hourly: [{ fxTime: '2026-12-08T15:00+08:00', temp: '16', text: '阴', pop: '30' }],
          });
        }
      }
      if (url.hostname === 'redir.qweatherapi.com') {
        return new Response(null, { status: 302, headers: { location: 'https://attacker.example.com/steal' } });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    };

    const proxy = createWeatherProxy(secrets, { fetchFn: mockFetch, lookupFn: publicLookup, now: () => 1_765_000_000_000,
      qweatherCredentials: { host: 'abc.qweatherapi.com', apiKey: 'qw_live_key_1234567890' } });

    // Open-Meteo search & forecast + AQI
    const omCandidates = await proxy.search({ provider: 'openmeteo', query: '上海' });
    assert.equal(omCandidates[0].name, 'Shanghai');
    assert.ok(omCandidates[0].detail?.includes('上海'));

    const omForecast = await proxy.forecast({
      provider: 'openmeteo',
      city: '上海',
      resolved: omCandidates[0],
      unit: 'c',
      includeAqi: true,
    });
    assert.equal(omForecast.condition, 'partly');
    assert.equal(omForecast.temperature, 20.4);
    assert.equal(omForecast.aqi, 42);
    assert.equal(omForecast.pm25, 11.4);
    assert.equal(omForecast.sunrise, '06:42');
    assert.equal(omForecast.daily.length, 2);
    assert.equal(omForecast.hourly.length, 2);

    // CMA search & forecast with Fahrenheit conversion + sunrise + alarm
    const cmaCandidates = await proxy.search({ provider: 'cma', query: '安吉' });
    assert.equal(cmaCandidates[0].id, '58445');
    const cmaForecast = await proxy.forecast({
      provider: 'cma',
      city: '安吉',
      resolved: cmaCandidates[0],
      unit: 'f',
    });
    assert.equal(cmaForecast.temperature, 50); // 10°C -> 50°F
    assert.equal(cmaForecast.sunrise, '06:51');
    assert.equal(cmaForecast.alarm, '大风蓝色预警');

    // QWeather search & forecast
    const qwCandidates = await proxy.search({ provider: 'qweather', query: '南京' });
    assert.equal(qwCandidates[0].id, '101190101');
    const qwForecast = await proxy.forecast({
      provider: 'qweather',
      city: '南京',
      resolved: qwCandidates[0],
      unit: 'c',
    });
    assert.equal(qwForecast.condition, 'rain');
    assert.equal(qwForecast.temperature, 15);
    assert.equal(qwForecast.daily[0].high, 18);
    assert.equal(qwForecast.hourly[0].precipitationProbability, 30);
    assert.ok(seenQWeatherKeys.every((entry) => entry.host === 'abc.qweatherapi.com' && entry.key === 'qw_live_key_1234567890'));

    // QWeather redirect MUST be blocked to prevent forwarding X-QW-Api-Key
    await assert.rejects(
      () => proxy.search({ provider: 'qweather', query: '南京', qweatherHost: 'redir.qweatherapi.com' }),
      (err: unknown) => err instanceof AppError && err.code === 'qweather_redirect_blocked',
    );
  });
});

test('markdownTasks scans authorized roots, preserves BOM+mixed CRLF/LF on toggle/rename, enforces read-only & 409 conflicts', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'notes', label: '笔记库', directory: rootDir, writable: true });

    const roDir = join(dataDir, '..', 'readonly-vault');
    await mkdir(roDir, { recursive: true });
    await writeFile(join(roDir, 'ro.md'), '- [ ] 只读任务\n', 'utf8');
    await roots.grant({ id: 'ro', label: '只读目录', directory: roDir, writable: false });

    const excludedDir = join(rootDir, 'Archive');
    await mkdir(excludedDir, { recursive: true });
    await writeFile(join(excludedDir, 'old.md'), '- [ ] 被排除任务\n', 'utf8');

    // UTF-8 BOM + mixed CRLF and LF + frontmatter + fenced code block
    const originalContent =
      '\uFEFF---\r\ntitle: 看板\r\n---\r\n' +
      '```md\n- [ ] 代码块里的假任务\n```\n' +
      '- [ ] 复习线性代数 📅 2026-12-10\r\n' +
      '- [/] 刷题集\n' +
      '- [x] 完成导论\r\n';
    const targetFile = join(rootDir, 'todo.md');
    await writeFile(targetFile, Buffer.from(originalContent, 'utf8'));

    const service = createMarkdownTaskService(roots, dataDir);
    const scanned = await service.scan({ rootId: 'notes', excludeFolders: ['Archive'] });
    assert.equal(scanned.scannedFiles, 1);
    assert.equal(scanned.tasks.length, 3);
    assert.deepEqual(
      scanned.tasks.map((t) => ({ line: t.line, status: t.status, title: t.title, dueAt: t.dueAt })),
      [
        { line: 7, status: 'todo', title: '复习线性代数', dueAt: '2026-12-10' },
        { line: 8, status: 'doing', title: '刷题集', dueAt: undefined },
        { line: 9, status: 'done', title: '完成导论', dueAt: undefined },
      ],
    );

    // Toggle line 7 todo -> done and verify BOM + every untouched line EOL byte-for-byte
    const firstTask = scanned.tasks[0];
    const toggled = await service.toggle({
      rootId: 'notes',
      path: 'todo.md',
      line: firstTask.line,
      status: 'done',
      expectedRawLine: firstTask.rawLine,
      lineHash: firstTask.lineHash,
      fileVersion: firstTask.fileVersion,
    });
    const afterToggleBytes = await readFile(targetFile);
    assert.deepEqual(afterToggleBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    const expectedAfterToggle = originalContent.replace('- [ ] 复习线性代数', '- [x] 复习线性代数');
    assert.deepEqual(afterToggleBytes, Buffer.from(expectedAfterToggle, 'utf8'));

    // Stale fileVersion / rawLine MUST fail with 409 note_conflict
    await assert.rejects(
      () => service.toggle({
        rootId: 'notes',
        path: 'todo.md',
        line: firstTask.line,
        status: 'doing',
        expectedRawLine: firstTask.rawLine,
        fileVersion: firstTask.fileVersion,
      }),
      (err: unknown) => err instanceof AppError && err.status === 409 && err.code === 'note_conflict',
    );

    // Rename line 7 preserves existing due date token and BOM/CRLF
    const renamed = await service.rename({
      rootId: 'notes',
      path: 'todo.md',
      line: firstTask.line,
      title: '精读线性代数讲义',
      expectedRawLine: toggled.rawLine,
      lineHash: toggled.lineHash,
      fileVersion: toggled.fileVersion,
    });
    assert.equal(renamed.title, '精读线性代数讲义');
    assert.ok(renamed.rawLine.includes('📅 2026-12-10'));
    const afterRenameBytes = await readFile(targetFile);
    assert.deepEqual(afterRenameBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.ok(afterRenameBytes.toString('utf8').includes('- [/] 刷题集\n- [x] 完成导论\r\n'));

    // Create task in a brand-new inbox file + append second task
    const created = await service.create({
      rootId: 'notes',
      path: 'inbox.md',
      title: '新收集箱任务',
      status: 'todo',
      dueAt: '2026-12-15',
    });
    assert.equal(created.createdFile, true);
    assert.equal(created.task.title, '新收集箱任务');
    const appended = await service.create({
      rootId: 'notes',
      path: 'inbox.md',
      title: '第二条任务',
      status: 'doing',
    });
    assert.equal(appended.createdFile, false);
    assert.equal(appended.task.line, 2);

    // Read-only root refuses mutation with 403
    const roScan = await service.scan({ rootId: 'ro' });
    await assert.rejects(
      () => service.toggle({
        rootId: 'ro',
        path: 'ro.md',
        line: roScan.tasks[0].line,
        status: 'done',
        expectedRawLine: roScan.tasks[0].rawLine,
        fileVersion: roScan.tasks[0].fileVersion,
      }),
      (err: unknown) => err instanceof AppError && err.status === 403 && err.code === 'read_only_root',
    );

    // Path traversal rejected
    await assert.rejects(
      () => service.create({ rootId: 'notes', path: '../escape.md', title: 'bad' }),
      (err: unknown) => err instanceof AppError && err.status === 400,
    );
  });
});

test('vaultStats computes counts, tags, words, vault age, excludes, and skips binary/oversized files safely', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'v', label: '知识库', directory: rootDir, writable: true });

    const sub = join(rootDir, 'Math');
    const excluded = join(rootDir, 'Templates');
    await mkdir(sub, { recursive: true });
    await mkdir(excluded, { recursive: true });

    const note1 = join(sub, '2025-12-08-linear.md');
    await writeFile(
      note1,
      '---\ntags:\n  - LinearAlgebra\n  - math/core\n---\n# 矩阵分解\n你好 world #复习 #math/core\n```js\nconst color = "#ff00aa"; // #fakeInCode\n```\n',
      'utf8',
    );
    await writeFile(join(rootDir, 'paper.pdf'), '%PDF-1.7\nfake pdf', 'utf8');
    await writeFile(join(rootDir, 'binary.md'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await writeFile(join(excluded, 'tpl.md'), '# 模板 #ignoredTag\n', 'utf8');

    // Set mtime of note1 to an older date inside current year for age check, keep paper.pdf today
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0).getTime(); // 2026-12-08 12:00 local
    const todayTs = new Date(2026, 11, 8, 9, 0, 0);
    await utimes(note1, todayTs, todayTs);
    await utimes(join(rootDir, 'binary.md'), todayTs, todayTs);

    const statsService = createVaultStatsService(roots, { now: () => fixedNow });
    const stats = await statsService.getStats({ rootId: 'v', excludeFolders: ['Templates'] });

    assert.equal(stats.markdownCount, 2); // note1 + binary.md (binary skipped safely for text metrics)
    assert.equal(stats.pdfCount, 1);
    assert.equal(stats.folderCount, 1); // Math
    assert.equal(stats.tagCount, 3); // linearalgebra, math/core, 复习 (no #ignoredTag, no #fakeInCode, no #ff00aa)
    assert.ok(stats.estimatedWords >= 7, `expected >=7 words, got ${stats.estimatedWords}`);
    assert.ok(stats.vaultAgeDays >= 365, `expected >=365 vaultAgeDays from filename 2025-12-08, got ${stats.vaultAgeDays}`);
    assert.equal(stats.modifiedToday, 2);
    assert.equal(stats.modifiedThisWeek, 2);
    assert.equal(stats.limited, false);

    // Cache invalidation works cleanly
    await writeFile(join(sub, 'extra.md'), '新笔记 #额外', 'utf8');
    const cached = await statsService.getStats({ rootId: 'v', excludeFolders: ['Templates'] });
    assert.equal(cached.markdownCount, 2);
    statsService.invalidateRoot('v');
    const refreshed = await statsService.getStats({ rootId: 'v', excludeFolders: ['Templates'] });
    assert.equal(refreshed.markdownCount, 3);
    assert.equal(refreshed.tagCount, 4);
  });
});

test('searchIndex performs bounded multi-term Markdown & PDF search with snippets, cache invalidation, and abort handling', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'docs', label: '学习资料', directory: rootDir, writable: true });

    await mkdir(join(rootDir, 'CS'), { recursive: true });
    await writeFile(
      join(rootDir, 'CS', 'raft.md'),
      '# Raft 共识算法\n\n## 领导者选举\n\nRaft 通过随机化选举超时来避免选票瓜分，保证强一致性。\n',
      'utf8',
    );
    await writeFile(join(rootDir, 'CS', 'Raft-Paper.pdf'), '%PDF-1.7\n', 'utf8');
    await writeFile(join(rootDir, 'other.md'), '# 操作系统\n进程调度与虚拟内存。\n', 'utf8');

    const index = createSearchIndexService(roots);
    const res = await index.search({ query: 'raft 选举' });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].path, 'CS/raft.md');
    assert.equal(res.items[0].heading, '领导者选举');
    assert.ok(res.items[0].snippet.includes('选举'));
    assert.ok(res.items[0].snippet.length <= 160);

    // Filename search matches both MD and PDF
    const pdfRes = await index.search({ query: 'raft' });
    assert.equal(pdfRes.items.length, 2);
    assert.ok(pdfRes.items.some((item) => item.kind === 'pdf' && item.path === 'CS/Raft-Paper.pdf'));

    // Cache invalidation picks up new files
    await writeFile(join(rootDir, 'CS', 'raft-log.md'), '# Raft 日志复制\n', 'utf8');
    assert.equal((await index.search({ query: '日志复制' })).items.length, 0);
    index.invalidateRoot('docs');
    assert.equal((await index.search({ query: '日志复制' })).items.length, 1);

    // Pre-aborted signal aborts cleanly
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => index.search({ query: 'raft', signal: controller.signal }),
      (err: unknown) => err instanceof AppError && err.code === 'search_aborted',
    );
  });
});

test('search index evicts old roots by weight and reports when dense notes exceed its indexing budget', async () => {
  await withTempWorkspace(async ({ base, dataDir }) => {
    const roots = createRootStore(dataDir);
    const index = createSearchIndexService(roots);
    const denseNote = '# marker\n'.repeat(100_000);
    try {
      for (const id of ['a', 'b', 'c']) {
        const directory = join(base, id);
        await mkdir(directory);
        await writeFile(join(directory, 'dense.md'), denseNote);
        await roots.grant({ id, label: id, directory, writable: false });
        assert.equal((await index.search({ query: 'marker', rootId: id })).items.length, 1);
      }

      await writeFile(join(base, 'c', 'fresh.md'), '# current\n');
      assert.equal((await index.search({ query: 'current', rootId: 'c' })).items.length, 0);
      await writeFile(join(base, 'a', 'fresh.md'), '# current\n');
      assert.equal((await index.search({ query: 'current', rootId: 'a' })).items.length, 1);

      index.clearCache();
      for (const name of ['dense-2.md', 'dense-3.md']) {
        await writeFile(join(base, 'a', name), denseNote);
      }
      const limited = await index.search({ query: 'marker', rootId: 'a' });
      assert.equal(limited.limited, true);
      assert.equal(limited.items.length, 2);
      assert.equal((await index.search({ query: 'dense', rootId: 'a' })).items.length, 3);
    } finally {
      index.clearCache();
    }
  });
});

test('search index releases concurrency slots after cancellation', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'docs', label: 'Notes', directory: rootDir, writable: false });
    await writeFile(join(rootDir, 'note.md'), '# Searchable\n');
    const index = createSearchIndexService(roots, { cacheTtlMs: 0 });
    const controller = new AbortController();
    const request = { query: 'searchable', rootId: 'docs' };
    const first = index.search({ ...request, signal: controller.signal });
    const second = index.search(request);
    const cancelled = assert.rejects(first, { code: 'search_aborted' });
    await assert.rejects(index.search(request), { code: 'search_busy', status: 429 });
    controller.abort();
    await cancelled;
    assert.equal((await second).items.length, 1);
    assert.equal((await index.search(request)).items.length, 1);
  });
});

test('localPlugins scans v1/v2/v3 manifests and bundle folders without executing code, rejecting invalid/hardlink/proto payloads', async () => {
  await withTempWorkspace(async ({ dataDir, rootDir }) => {
    const roots = createRootStore(dataDir);
    await roots.grant({ id: 'plugs', label: '本地插件', directory: rootDir, writable: true });

    // 1. Valid single-file v3 plugin (code throws if ever executed on server!)
    const v3Plugin = {
      format: 'mlw-plugin',
      apiVersion: 3,
      id: 'focus-radar',
      name: '专注雷达',
      version: '1.2.0',
      description: '展示每周专注趋势',
      icon: 'chart',
      slots: ['home'],
      permissions: ['read:focus', 'write:tasks'],
      fields: [{ key: 'days', label: '统计天数', kind: 'number', default: 7 }],
      code: 'throw new Error("MUST_NEVER_EXECUTE_ON_SERVER");',
    };
    await writeFile(join(rootDir, 'focus-radar.mlw-plugin.json'), JSON.stringify(v3Plugin), 'utf8');

    // 2. Valid bundle directory: manifest.json + index.js
    const bundleDir = join(rootDir, 'review-box');
    await mkdir(bundleDir, { recursive: true });
    await writeFile(
      join(bundleDir, 'manifest.json'),
      JSON.stringify({
        format: 'mlw-plugin',
        apiVersion: 2,
        id: 'review-box',
        name: '复习盒',
        version: '0.1.0',
        description: 'bundle plugin',
        permissions: ['read:courses'],
        fields: [],
      }),
      'utf8',
    );
    await writeFile(join(bundleDir, 'index.js'), 'process.exit(99); return { view: [] };', 'utf8');

    // 3. Invalid JSON with __proto__ key rejected cleanly into errors[]
    await writeFile(
      join(rootDir, 'evil.json'),
      '{"format":"mlw-plugin","apiVersion":2,"id":"evil","name":"Evil","version":"1.0.0","description":"","fields":[],"code":"1","__proto__":{"polluted":true}}',
      'utf8',
    );

    // 4. Hardlink file rejected cleanly (never trusted)
    const hardlinkSrc = join(rootDir, 'src-link.txt');
    const hardlinkTarget = join(rootDir, 'linked.mlw-plugin.json');
    await writeFile(hardlinkSrc, JSON.stringify({ ...v3Plugin, id: 'hardlinked' }), 'utf8');
    await link(hardlinkSrc, hardlinkTarget);

    // Optional symlink test (skip gracefully if Windows lacks symlink privilege)
    let createdSymlink = false;
    try {
      await symlink(join(rootDir, 'focus-radar.mlw-plugin.json'), join(rootDir, 'sym.mlw-plugin.json'));
      createdSymlink = true;
    } catch {
      // Windows non-elevated accounts may disallow file symlinks; hardlink check above still verifies link rejection.
    }

    const scanner = createLocalPluginScanner(roots);
    const result = await scanner.scan({ rootId: 'plugs' });

    assert.equal(result.limited, false);
    assert.deepEqual(
      result.plugins.map((p) => ({ id: p.manifest.id, apiVersion: p.manifest.apiVersion, path: p.path })),
      [
        { id: 'focus-radar', apiVersion: 3, path: 'focus-radar.mlw-plugin.json' },
        { id: 'review-box', apiVersion: 2, path: 'review-box/manifest.json' },
      ],
    );
    assert.equal(result.plugins[1].manifest.code, 'process.exit(99); return { view: [] };');
    assert.ok(result.plugins[0].hash.length === 64);
    assert.ok(result.errors.some((e) => e.path === 'evil.json'));
    assert.ok(result.errors.some((e) => e.path === 'linked.mlw-plugin.json'));
    if (createdSymlink) {
      assert.equal(result.plugins.some((p) => p.path === 'sym.mlw-plugin.json'), false);
    }
  });
});

test('rssState persists read/starred IDs atomically with FIFO 1000-item bounds and never touches workspace.json', async () => {
  await withTempWorkspace(async ({ dataDir }) => {
    const store = createRssStateStore(dataDir);
    assert.deepEqual(await store.load(), { readIds: [], starredIds: [] });

    const s1 = await store.update({
      markRead: ['a1', 'a2', 'a1'],
      toggleStar: 'a2',
    });
    assert.deepEqual(s1, { readIds: ['a1', 'a2'], starredIds: ['a2'] });

    const s2 = await store.update({
      markUnread: ['a1'],
      toggleStar: 'a2',
      starIds: ['a3'],
    });
    assert.deepEqual(s2, { readIds: ['a2'], starredIds: ['a3'] });

    // Bounded FIFO cap at MAX_RSS_STATE_IDS (1000)
    for (let batch = 0; batch < 6; batch += 1) {
      const ids = Array.from({ length: 200 }, (_, i) => `item-${batch * 200 + i}`);
      await store.update({ markRead: ids });
    }
    const capped = await store.load();
    assert.equal(capped.readIds.length, MAX_RSS_STATE_IDS);
    assert.equal(capped.readIds[0], 'item-200');
    assert.equal(capped.readIds.at(-1), 'item-1199');

    // Invalid control-char ID rejected
    await assert.rejects(
      () => store.update({ markRead: ['bad\nid'] }),
      (err: unknown) => err instanceof AppError && err.code === 'invalid_rss_state_patch',
    );

    // Ensure workspace.json was never created
    const workspaceRaw = await readFile(join(dataDir, 'workspace.json'), 'utf8').catch(() => null);
    assert.equal(workspaceRaw, null);

    assert.deepEqual(await store.clear(), { readIds: [], starredIds: [] });
  });
});
