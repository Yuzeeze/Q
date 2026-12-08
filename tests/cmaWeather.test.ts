import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CmaWeatherCache,
  fetchCmaWeather,
  isValidCmaStationId,
  mapCmaWeatherText,
  searchCmaStations,
} from '../server/cmaWeather.ts';
import { AppError } from '../server/filesystem.ts';
import type { DnsLookupFn } from '../server/ssrfGuard.ts';

const cmaPublicLookup: DnsLookupFn = async (hostname) => {
  assert.equal(hostname, 'weather.cma.cn');
  return [{ address: '111.205.114.23', family: 4 }];
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

test('searchCmaStations parses CMA autocomplete formats, handles province-prefixed queries, and enforces browser UA', async () => {
  const seenUrls: string[] = [];
  const seenUserAgents: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    seenUrls.push(url.href);
    const headers = init?.headers as Record<string, string> | undefined;
    seenUserAgents.push(headers?.['User-Agent'] ?? '');
    assert.equal(url.hostname, 'weather.cma.cn');
    assert.equal(init?.credentials, 'omit');

    const q = url.searchParams.get('q') ?? '';
    if (q === '南京') {
      return jsonResponse({
        code: 0,
        msg: 'success',
        data: [
          '58238|南京|Nanjing|中国|江苏|南京',
          '58238|南京|Nanjing|中国|江苏|南京',
          '59129|南靖|Nanjing|中国|福建|漳州',
          'bad!id|无效站点|Invalid|中国|江苏|南京',
        ],
      });
    }
    if (q === '浙江 安吉') {
      return jsonResponse({ code: 0, msg: 'success', data: [] });
    }
    if (q === '安吉') {
      return jsonResponse({
        code: 0,
        msg: 'success',
        data: [
          '58445|安吉|Anji|中国|浙江|湖州',
          '57999|安吉镇|Anji|中国|四川|成都',
        ],
      });
    }
    return jsonResponse({ code: 0, msg: 'success', data: [] });
  };

  const nanjing = await searchCmaStations('南京', { fetchFn: mockFetch, lookupFn: cmaPublicLookup });
  assert.deepEqual(nanjing, [
    { id: '58238', name: '南京', detail: '江苏 · 南京', province: '江苏', city: '南京' },
    { id: '59129', name: '南靖', detail: '福建 · 漳州', province: '福建', city: '漳州' },
  ]);

  const anji = await searchCmaStations('浙江 安吉', { fetchFn: mockFetch, lookupFn: cmaPublicLookup });
  assert.deepEqual(anji, [
    { id: '58445', name: '安吉', detail: '浙江 · 湖州', province: '浙江', city: '湖州' },
  ]);

  assert.ok(seenUserAgents.every((ua) => ua.includes('Mozilla/5.0') && !ua.toLowerCase().includes('curl')));
  assert.equal(await searchCmaStations('   ', { fetchFn: mockFetch, lookupFn: cmaPublicLookup }).then((r) => r.length), 0);

  await assert.rejects(
    () => searchCmaStations('a'.repeat(81), { fetchFn: mockFetch, lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'invalid_query',
  );
});

test('mapCmaWeatherText maps all canonical Chinese weather descriptions and wind/precip overrides', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['毛毛雨', 'rain'],
    ['小雨', 'rain'],
    ['中雨', 'rain'],
    ['阵雨', 'rain'],
    ['大雨', 'heavyRain'],
    ['暴雨', 'heavyRain'],
    ['雷阵雨', 'storm'],
    ['雷阵雨伴有冰雹', 'storm'],
    ['小雪', 'snow'],
    ['雨夹雪', 'snow'],
    ['雾', 'fog'],
    ['轻霾', 'fog'],
    ['扬沙', 'fog'],
    ['阴', 'cloudy'],
    ['多云', 'cloudy'],
    ['晴间多云', 'partly'],
    ['少云', 'partly'],
    ['晴', 'clear'],
    ['大风', 'wind'],
  ];

  for (const [text, expected] of cases) {
    assert.equal(mapCmaWeatherText(text).condition, expected, `expected ${text} -> ${expected}`);
  }

  // Strong wind elevates clear/cloudy text to 'wind'
  assert.equal(mapCmaWeatherText('晴', { windSpeedMs: 11.2 }).condition, 'wind');
  assert.equal(mapCmaWeatherText('多云', { windScale: '6-7级' }).condition, 'wind');
  // Active precipitation overrides stale dry daily text
  assert.equal(mapCmaWeatherText('多云', { precipitationMm: 1.5 }).condition, 'rain');
  assert.equal(mapCmaWeatherText('多云', { precipitationMm: 8.0 }).condition, 'heavyRain');
});

test('fetchCmaWeather validates stationId, merges now+view endpoints, filters 9999 sentinels, and caches within TTL', async () => {
  for (const invalid of ['', '123', '../etc', '58457?foo=1', '58457/abc', 'A'.repeat(13), '58457 ']) {
    assert.equal(isValidCmaStationId(invalid), false, `expected ${invalid} invalid`);
  }
  await assert.rejects(
    () => fetchCmaWeather('../etc', { lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'invalid_station_id',
  );

  let requests = 0;
  let fakeNow = 1_765_000_000_000;
  const cache = new CmaWeatherCache(4, 15 * 60 * 1000);

  const mockFetch: typeof fetch = async (input) => {
    requests += 1;
    const url = new URL(String(input));
    if (url.pathname === '/api/now/58445') {
      return jsonResponse({
        code: 0,
        msg: 'success',
        data: {
          location: { id: '58445', name: '安吉', path: '中国, 浙江, 湖州, 安吉' },
          now: {
            temperature: 16.4,
            feelst: 15.8,
            humidity: 72,
            windDirection: '东北风',
            windScale: '3级',
            windSpeed: 3.6,
            precipitation: 0,
          },
          lastUpdate: '2026/12/08 15:00',
        },
      });
    }
    if (url.pathname === '/api/weather/view' && url.searchParams.get('stationid') === '58445') {
      return jsonResponse({
        code: 0,
        msg: 'success',
        data: {
          location: { id: '58445', name: '安吉', path: '中国, 浙江, 湖州, 安吉' },
          daily: [
            {
              date: '2026/12/08',
              high: 19,
              low: 9,
              dayText: '小雨',
              nightText: '阴',
            },
          ],
          now: { temperature: 16.0, feelst: 9999 },
          lastUpdate: '2026/12/08 15:00',
        },
      });
    }
    return jsonResponse({ code: 1, msg: 'not found' }, 404);
  };

  const first = await fetchCmaWeather('58445', {
    cache,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: cmaPublicLookup,
  });
  assert.equal(first.cached, false);
  assert.equal(requests, 2);
  assert.deepEqual(first.weather, {
    stationId: '58445',
    name: '安吉',
    locationPath: '中国, 浙江, 湖州, 安吉',
    condition: 'rain',
    weatherText: '小雨',
    temperature: 16.4,
    feelsLike: 15.8,
    humidity: 72,
    windDirection: '东北风',
    windScale: '3级',
    windSpeedMs: 3.6,
    precipitationMm: 0,
    high: 19,
    low: 9,
    lastUpdate: '2026/12/08 15:00',
    fetchedAt: fakeNow,
  });

  // Within 15-min TTL -> cache hit, zero extra fetches
  fakeNow += 5 * 60 * 1000;
  const second = await fetchCmaWeather('58445', {
    cache,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: cmaPublicLookup,
  });
  assert.equal(second.cached, true);
  assert.equal(requests, 2);

  // Past 15-min TTL -> refetches
  fakeNow += 11 * 60 * 1000;
  const expired = await fetchCmaWeather('58445', {
    cache,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: cmaPublicLookup,
  });
  assert.equal(expired.cached, false);
  assert.equal(requests, 4);

  // Partial fallback: /api/now fails, /api/weather/view succeeds (filtering 9999 sentinel)
  const partialFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/api/now/')) {
      return jsonResponse({ code: 500 }, 502);
    }
    return jsonResponse({
      code: 0,
      data: {
        location: { name: '南京' },
        now: { temperature: 12.2, feelst: 9999, humidity: 9999 },
        daily: [{ high: 15, low: 5, dayText: '9999', nightText: '晴' }],
      },
    });
  };
  const partial = await fetchCmaWeather('58238', {
    cache,
    fetchFn: partialFetch,
    lookupFn: cmaPublicLookup,
  });
  assert.equal(partial.weather.name, '南京');
  assert.equal(partial.weather.temperature, 12.2);
  assert.equal(partial.weather.feelsLike, undefined);
  assert.equal(partial.weather.humidity, undefined);
  assert.equal(partial.weather.condition, 'clear');
  assert.equal(partial.weather.high, 15);
  assert.equal(partial.weather.low, 5);
});

test('fetchCmaWeather handles upstream HTTP errors, malformed JSON, and missing temperature cleanly', async () => {
  const failingFetch: typeof fetch = async () => new Response('upstream error', { status: 503 });
  await assert.rejects(
    () => fetchCmaWeather('58457', { cache: new CmaWeatherCache(), fetchFn: failingFetch, lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'cma_http_error',
  );

  const badJsonFetch: typeof fetch = async () => new Response('{not json', { status: 200 });
  await assert.rejects(
    () => fetchCmaWeather('58457', { cache: new CmaWeatherCache(), fetchFn: badJsonFetch, lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'cma_invalid_json',
  );

  const missingTempFetch: typeof fetch = async () =>
    jsonResponse({ code: 0, data: { location: { name: '杭州' }, now: { temperature: 9999 } } });
  await assert.rejects(
    () => fetchCmaWeather('58457', { cache: new CmaWeatherCache(), fetchFn: missingTempFetch, lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'cma_missing_temperature',
  );

  // SSRF host lock: redirect to another host must be blocked by allowedHosts
  const redirectFetch: typeof fetch = async () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example.com/api' } });
  await assert.rejects(
    () => fetchCmaWeather('58457', { cache: new CmaWeatherCache(), fetchFn: redirectFetch, lookupFn: cmaPublicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'host_not_allowed',
  );
});
