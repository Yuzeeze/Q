import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../server/filesystem.ts';
import { readResponseBody } from '../server/responseBody.ts';
import {
  RssFeedCache,
  clipArticleMarkdown,
  fetchRssFeed,
  htmlToCleanMarkdown,
  parseRssFeed,
} from '../server/rssProxy.ts';
import {
  assertPublicUrl,
  fetchSafePublic,
  isBlockedHostname,
  isBlockedIp,
} from '../server/ssrfGuard.ts';
import type { DnsLookupFn } from '../server/ssrfGuard.ts';
import { RootWatcher } from '../server/watcher.ts';
import type { RootWatchEvent } from '../server/watcher.ts';

const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

test('bounded response reader releases the stream lock on completion and cancellation', async () => {
  const successful = new Response('abc').body!;
  const tooLarge = () => new Error('size limit');
  assert.equal((await readResponseBody(successful, 3, tooLarge)).toString(), 'abc');
  assert.equal(successful.locked, false);

  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readResponseBody(oversized, 3, tooLarge), /size limit/u);
  assert.equal(cancelled, true);
  assert.equal(oversized.locked, false);
});

function makeStreamResponse(
  chunks: readonly Uint8Array[],
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: init.headers,
  });
}

test('isBlockedIp blocks all private, loopback, metadata, reserved, mapped, and malformed IPs', () => {
  const blocked = [
    // IPv4 loopback, unspecified, private, CGNAT, link-local / metadata
    '0.0.0.0',
    '0.255.255.255',
    '10.0.0.1',
    '10.255.255.254',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    // IPv4 special / test / benchmark / multicast / reserved / broadcast
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.42',
    '203.0.113.99',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6 loopback, unspecified, ULA, link-local, site-local, multicast, doc, tunneling
    '::',
    '0:0:0:0:0:0:0:0',
    '::1',
    '[::1]',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'febf::ffff',
    'fec0::1',
    'ff02::1',
    '2001:db8::1',
    '3fff::1',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '2001:30::1',
    '2001:100::1',
    '2002:7f00:1::',
    '100::1',
    '100:0:0:1::1',
    '5f00::1',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
    // IPv4-mapped & IPv4-compatible & IPv4-translated IPv6
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '[::ffff:127.0.0.1]',
    '::ffff:7f00:1',
    '::ffff:7f00:0001',
    '0:0:0:0:0:ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.1',
    '::ffff:0.0.0.0',
    '::ffff:0:127.0.0.1',
    '::127.0.0.1',
    '::7f00:1',
    '::10.0.0.1',
    '::169.254.169.254',
    // Zone-scoped, octal/hex/short, whitespace, and malformed strings (fail-closed)
    'fe80::1%eth0',
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '127.1',
    '127.0.0.01',
    '1.2.3.4::',
    '1:2:3:4::5:6:7:8',
    '2001:db8:::',
    '',
    ' 8.8.8.8',
    'not-an-ip',
    'localhost',
  ];

  for (const ip of blocked) {
    assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
  }

  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '9.255.255.255',
    '11.0.0.1',
    '93.184.216.34',
    '100.63.255.255',
    '100.128.0.1',
    '140.82.114.4',
    '172.15.255.255',
    '172.32.0.1',
    '192.167.255.255',
    '192.169.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2a00:1450:4001:81a::200e',
    '::ffff:93.184.216.34',
  ];

  for (const ip of allowed) {
    assert.equal(isBlockedIp(ip), false, `expected ${ip} to be allowed`);
  }
});

test('isBlockedHostname and assertPublicUrl enforce scheme, credentials, ports, hostnames, and all DNS records', async () => {
  for (const host of [
    'localhost',
    'localhost.',
    'LOCALHOST',
    'api.localhost',
    'api.localhost.',
    'printer.local',
    'service.internal',
    'metadata.google.internal',
    'router.home.arpa',
    'intranet',
    'bad..example.com',
  ]) {
    assert.equal(isBlockedHostname(host), true, `expected host ${host} to be blocked`);
  }
  assert.equal(isBlockedHostname('example.com'), false);
  assert.equal(isBlockedHostname('feeds.github.blog.'), false);

  // Protocol / credentials / port checks
  await assert.rejects(() => assertPublicUrl('http://example.com/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_protocol');
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_protocol');
  await assert.rejects(() => assertPublicUrl('https://user:pass@example.com/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_credentials');
  await assert.rejects(() => assertPublicUrl('https://@example.com/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_credentials');
  await assert.rejects(() => assertPublicUrl('https://example.com:8443/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_port');
  await assert.rejects(() => assertPublicUrl('https://example.com:80/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_port');

  // Obfuscated loopback IP literals canonicalized by WHATWG URL
  for (const sneaky of [
    'https://127.0.0.1/secret',
    'https://0177.0.0.1/secret',
    'https://2130706433/secret',
    'https://0x7f000001/secret',
    'https://[::1]/secret',
    'https://[::ffff:127.0.0.1]/secret',
    'https://[::ffff:7f00:1]/secret',
    'https://169.254.169.254/latest/meta-data/',
  ]) {
    await assert.rejects(() => assertPublicUrl(sneaky, { lookupFn: publicLookup }), (err: unknown) =>
      err instanceof AppError && err.code === 'blocked_ip');
  }

  // Local hostname checks (with trailing dot too)
  await assert.rejects(() => assertPublicUrl('https://foo.localhost./rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_host');
  await assert.rejects(() => assertPublicUrl('https://nas.local/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_host');
  await assert.rejects(() => assertPublicUrl('https://db.internal/rss', { lookupFn: publicLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_host');

  // Multi-record DNS rebinding: ANY single private IP rejects the whole resolution
  const mixedLookup: DnsLookupFn = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  await assert.rejects(() => assertPublicUrl('https://rebind.example.com/rss', { lookupFn: mixedLookup }), (err: unknown) =>
    err instanceof AppError && err.code === 'blocked_ip');

  // Default ports normalize cleanly and valid public resolution succeeds
  const ok = await assertPublicUrl('https://example.com:443/feed.xml', { lookupFn: publicLookup });
  assert.deepEqual(ok.addresses, ['93.184.216.34']);

  const okHttp = await assertPublicUrl('http://example.com:80/feed.xml', { allowHttp: true, lookupFn: publicLookup });
  assert.equal(okHttp.url.protocol, 'http:');

  // Allowlist check
  await assert.rejects(
    () => assertPublicUrl('https://other.example.com/feed', {
      allowedHosts: new Set(['allowed.example.com']),
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'host_not_allowed',
  );
});

test('fetchSafePublic blocks redirects to loopback/metadata, downgrades, loops, and oversized bodies', async () => {
  const seenCredentials: Array<RequestCredentials | undefined> = [];
  const fetchRedirectToLoopback: typeof fetch = async (input, init) => {
    seenCredentials.push(init?.credentials);
    assert.equal(init?.redirect, 'manual');
    const url = String(input);
    if (url === 'https://good.example.com/start') {
      return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/admin' } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/start', { fetchFn: fetchRedirectToLoopback, lookupFn: publicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_ip',
  );
  assert.deepEqual(seenCredentials, ['omit']);

  // Protocol-relative redirect to AWS/GCP cloud metadata IP
  const fetchRedirectToMetadata: typeof fetch = async () =>
    new Response(null, { status: 307, headers: { location: '//169.254.169.254/latest/meta-data/' } });
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/start', { fetchFn: fetchRedirectToMetadata, lookupFn: publicLookup }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_ip',
  );

  // Redirect to a domain whose DNS resolves to private address
  const dnsMap: DnsLookupFn = async (host) => {
    if (host === 'evil-rebind.example.com') return [{ address: '10.0.0.5', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const fetchRedirectToPrivateDns: typeof fetch = async () =>
    new Response(null, { status: 301, headers: { location: 'https://evil-rebind.example.com/x' } });
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/start', { fetchFn: fetchRedirectToPrivateDns, lookupFn: dnsMap }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_ip',
  );

  // HTTPS -> HTTP downgrade blocked even when allowHttp is true
  const fetchDowngrade: typeof fetch = async () =>
    new Response(null, { status: 302, headers: { location: 'http://good.example.com/insecure' } });
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/start', {
      allowHttp: true,
      fetchFn: fetchDowngrade,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_protocol',
  );

  // Redirect loop exceeding maxRedirects
  let hops = 0;
  const fetchLoop: typeof fetch = async () => {
    hops += 1;
    return new Response(null, { status: 302, headers: { location: `https://good.example.com/hop/${hops}` } });
  };
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/hop/0', {
      maxRedirects: 3,
      fetchFn: fetchLoop,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'too_many_redirects',
  );
  assert.equal(hops, 4); // initial + 3 redirect hops -> 4th response is still 302

  // Valid multi-hop redirect succeeds
  const fetchChain: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/a')) return new Response(null, { status: 301, headers: { location: '/b' } });
    return makeStreamResponse([new TextEncoder().encode('ok-body')], {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  };
  const result = await fetchSafePublic('https://good.example.com/a', { fetchFn: fetchChain, lookupFn: publicLookup });
  assert.equal(result.url, 'https://good.example.com/b');
  assert.equal(result.status, 200);
  assert.equal(result.text, 'ok-body');

  // Oversized streaming body (without Content-Length header) is rejected mid-stream
  let chunksPulled = 0;
  const fetchOversized: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64).fill(65));
        if (chunksPulled > 20) controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/huge', {
      maxBytes: 150,
      fetchFn: fetchOversized,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'response_too_large',
  );
  assert.ok(chunksPulled <= 4, `expected stream to stop early, pulled ${chunksPulled}`);

  // Oversized Content-Length header rejected immediately
  const fetchLargeHeader: typeof fetch = async () =>
    makeStreamResponse([new Uint8Array(10)], {
      status: 200,
      headers: { 'content-length': '999999' },
    });
  await assert.rejects(
    () => fetchSafePublic('https://good.example.com/header-huge', {
      maxBytes: 100,
      fetchFn: fetchLargeHeader,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'response_too_large',
  );
  // Slow DNS resolution is aborted promptly when timeoutMs elapses
  let slowDnsTimer: ReturnType<typeof setTimeout> | undefined;
  const slowLookup: DnsLookupFn = () =>
    new Promise((resolve) => {
      slowDnsTimer = setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 2000);
    });
  const dnsStart = Date.now();
  try {
    await assert.rejects(
      () => fetchSafePublic('https://slow-dns.example.com/feed', {
        timeoutMs: 60,
        fetchFn: fetchChain,
        lookupFn: slowLookup,
      }),
      (err: unknown) => err instanceof AppError && err.code === 'fetch_timeout',
    );
    assert.ok(Date.now() - dnsStart < 500, 'slow DNS must honor timeoutMs deadline');
  } finally {
    if (slowDnsTimer) clearTimeout(slowDnsTimer);
  }
});

test('parseRssFeed handles RSS 2.0 CDATA, entities, enclosures, WeChat data-src, and RDF 1.0', () => {
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel>
      <title>Tech &amp; Notes</title>
      <link>https://blog.example.com</link>
      <description>Weekly digest &amp;lt;escaped&amp;gt;</description>
      <!-- <item><title>Commented Out</title></item> -->
      <item>
        <title><![CDATA[WeChat & CDATA <Episode #1>]]></title>
        <link>/posts/ep-1</link>
        <guid isPermaLink="false">ep-1</guid>
        <pubDate>Tue, 08 Dec 2026 09:30:00 GMT</pubDate>
        <dc:creator>Alice &#x4E2D;&#25991;</dc:creator>
        <category>AI</category>
        <category>ai</category>
        <category>Podcast</category>
        <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1234567" />
        <description><![CDATA[<p>Summary with <script>alert(1)</script>clean text.</p>]]></description>
        <content:encoded><![CDATA[
          <p onclick="evil()">Hello!</p>
          <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="https://mmbiz.qpic.cn/sz_mmbiz_png/cover.png" alt="WeChat Cover" />
          <script>window.pwned = true;</script>
        ]]></content:encoded>
      </item>
      <item>
        <title>Video Demo</title>
        <link>javascript:alert(1)</link>
        <guid>https://blog.example.com/posts/video-demo</guid>
        <enclosure url="https://cdn.example.com/demo.mp4" type="video/mp4" length="987654" />
        <description>Demo clip &mdash; enjoy!</description>
      </item>
    </channel>
  </rss>`;

  const feed = parseRssFeed(rssXml, 'https://blog.example.com/rss.xml');
  assert.equal(feed.format, 'rss');
  assert.equal(feed.title, 'Tech & Notes');
  assert.equal(feed.description, 'Weekly digest <escaped>');
  assert.equal(feed.entries.length, 2);

  const first = feed.entries[0];
  assert.equal(first.title, 'WeChat & CDATA');
  assert.equal(first.url, 'https://blog.example.com/posts/ep-1');
  assert.equal(first.publishedAt, '2026-12-08T09:30:00.000Z');
  assert.equal(first.author, 'Alice 中文');
  assert.deepEqual(first.categories, ['AI', 'Podcast']);
  assert.deepEqual(first.enclosure, {
    url: 'https://cdn.example.com/ep1.mp3',
    type: 'audio/mpeg',
    kind: 'audio',
    length: 1234567,
  });
  assert.equal(first.thumbnail, 'https://mmbiz.qpic.cn/sz_mmbiz_png/cover.png');
  assert.ok(first.contentHtml.includes('src="https://mmbiz.qpic.cn/sz_mmbiz_png/cover.png"'));
  assert.equal(first.contentHtml.includes('<script'), false);
  assert.equal(first.contentHtml.includes('onclick='), false);
  assert.equal(first.summary, 'Summary with clean text.');

  const second = feed.entries[1];
  // Unsafe javascript: <link> rejected; falls back to safe permalink <guid>
  assert.equal(second.url, 'https://blog.example.com/posts/video-demo');
  assert.equal(second.enclosure?.kind, 'video');
  assert.equal(second.summary, 'Demo clip — enjoy!');

  // RDF / RSS 1.0
  const rdfXml = `<?xml version="1.0"?>
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel rdf:about="https://rdf.example.org/">
      <title>RDF Journal</title>
      <link>https://rdf.example.org/</link>
    </channel>
    <item rdf:about="https://rdf.example.org/paper/42">
      <title>Semantic Web Revisited</title>
      <dc:date>2026-11-01T12:00:00Z</dc:date>
      <dc:creator>Bob</dc:creator>
      <dc:subject>Systems</dc:subject>
      <description>Compact overview.</description>
    </item>
  </rdf:RDF>`;
  const rdfFeed = parseRssFeed(rdfXml);
  assert.equal(rdfFeed.format, 'rdf');
  assert.equal(rdfFeed.entries.length, 1);
  assert.equal(rdfFeed.entries[0].url, 'https://rdf.example.org/paper/42');
  assert.deepEqual(rdfFeed.entries[0].categories, ['Systems']);
  assert.equal(rdfFeed.entries[0].publishedAt, '2026-11-01T12:00:00.000Z');
});

test('parseRssFeed handles Atom 1.0 arXiv and GitHub Release quirks and 80-entry cap', () => {
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
    <title>arXiv &amp; Releases</title>
    <link href="https://github.com/org/repo/releases" rel="alternate" type="text/html" />
    <updated>2026-12-08T10:00:00Z</updated>
    <entry>
      <id>http://arxiv.org/abs/2612.00001v1</id>
      <published>2026-12-07T18:00:00Z</published>
      <updated>2026-12-08T01:00:00Z</updated>
      <title>Scaling Sparse Attention for n &lt; 10 and k &gt; 2
        in Long-Horizon Reasoning</title>
      <author><name>Jane Doe</name></author>
      <author><name>John Smith</name></author>
      <link title="pdf" href="https://arxiv.org/pdf/2612.00001v1" rel="related" type="application/pdf" />
      <link href="https://arxiv.org/abs/2612.00001v1" rel="alternate" type="text/html" />
      <category term="cs.AI" label="Artificial Intelligence" />
      <category term="cs.LG" />
      <summary type="text">We propose a linear-memory mechanism.</summary>
    </entry>
    <entry>
      <id>tag:github.com,2008:Repository/1/v2.0.0</id>
      <updated>2026-12-08T08:00:00Z</updated>
      <title>v2.0.0</title>
      <link rel="alternate" type="text/html" href="/org/repo/releases/tag/v2.0.0" />
      <media:thumbnail url="https://avatars.githubusercontent.com/u/1" />
      <content type="html">&lt;h2&gt;What&amp;apos;s Changed&lt;/h2&gt;&lt;p&gt;Fast startup&lt;/p&gt;</content>
    </entry>
  </feed>`;

  const feed = parseRssFeed(atomXml, 'https://github.com/org/repo/releases.atom');
  assert.equal(feed.format, 'atom');
  assert.equal(feed.entries.length, 2);

  const paper = feed.entries[0];
  assert.equal(paper.title, 'Scaling Sparse Attention for n < 10 and k > 2 in Long-Horizon Reasoning');
  assert.equal(paper.url, 'https://arxiv.org/abs/2612.00001v1');
  assert.equal(paper.author, 'Jane Doe, John Smith');
  assert.deepEqual(paper.categories, ['Artificial Intelligence', 'cs.LG']);
  assert.equal(paper.publishedAt, '2026-12-07T18:00:00.000Z');

  const release = feed.entries[1];
  assert.equal(release.url, 'https://github.com/org/repo/releases/tag/v2.0.0');
  assert.equal(release.thumbnail, 'https://avatars.githubusercontent.com/u/1');
  assert.ok(release.contentHtml.includes('<h2>'));

  // Entry cap: 100 items truncated to 80
  const manyItems = Array.from({ length: 100 }, (_, idx) => `<item><title>Item ${idx}</title><link>https://example.com/${idx}</link></item>`).join('');
  const capped = parseRssFeed(`<rss version="2.0"><channel><title>Big</title>${manyItems}</channel></rss>`);
  assert.equal(capped.entries.length, 80);

  // Non-feed document rejected
  assert.throws(() => parseRssFeed('<html><body>Not a feed</body></html>'), (err: unknown) =>
    err instanceof AppError && err.code === 'invalid_feed');

  // Unicode U+0130 ('İ') length-expanding lowercase must not drift XML/HTML tag offsets
  const turkishRss =
    '<rss><channel><title>\u0130brahim Notes</title><item><title>Paper \u01301</title>' +
    '<link>https://example.com/1</link>' +
    '<description><![CDATA[<p>\u0130stanbul</p><img src="https://cdn.example.com/ist.png" />]]></description>' +
    '</item></channel></rss>';
  const turkishFeed = parseRssFeed(turkishRss);
  assert.equal(turkishFeed.title, '\u0130brahim Notes');
  assert.equal(turkishFeed.entries.length, 1);
  assert.equal(turkishFeed.entries[0].title, 'Paper \u01301');
  assert.equal(turkishFeed.entries[0].thumbnail, 'https://cdn.example.com/ist.png');

  // Feed HTML sanitization enforces strict tag allowlist (drops <base>, <link>, <math>, <portal>, <frame>)
  const unsafeHtmlRss =
    '<rss><channel><title>Sanitize</title><item><title>Test</title><link>https://example.com/s</link>' +
    '<description><![CDATA[<base href="https://evil.example/"><link href="https://evil.example/a.css">' +
    '<math><mtext>hi</mtext></math><portal src="https://evil.example/p"></portal>' +
    '<frame src="https://evil.example/f"><p>ok</p>]]></description></item></channel></rss>';
  const sanitizedFeed = parseRssFeed(unsafeHtmlRss);
  assert.equal(sanitizedFeed.entries[0].contentHtml, '<p>ok</p>');
});

test('htmlToCleanMarkdown strips XSS vectors/boilerplate and converts structure cleanly', () => {
  const dirtyHtml = `
    <!-- secret comment -->
    <nav><a href="/home">Home</a></nav>
    <style>body { color: red; }</style>
    <script>alert("xss")</script>
    <iframe src="https://evil.example.com/embed"></iframe>
    <article>
      <h1>Main Title</h1>
      <p>Hello <strong onclick="steal()">World</strong> and <em>friends</em> with <code>const x = \`a\`</code>.</p>
      <p>
        <a href="java&#x09;script:alert(1)">Bad JS Link</a>
        | <a href="data:text/html,<script>alert(1)</script>">Bad Data Link</a>
        | <a href="/docs/guide">Good Relative Link</a>
      </p>
      <img src="data:image/svg+xml,<svg/>" data-src="/assets/diagram.png" alt="Architecture" onerror="alert(2)" />
      <img src="javascript:alert(3)" alt="EvilImg" />
      <a href="/full"><img data-src="https://cdn.example.com/thumb.jpg" alt="Thumb" /></a>
      <blockquote><p>Quoted insight</p></blockquote>
      <ul>
        <li>First item
          <ul><li>Nested item</li></ul>
        </li>
        <li>Second item</li>
      </ul>
      <ol start="3">
        <li>Step three</li>
        <li>Step four</li>
      </ol>
      <pre><code class="language-ts">const y = 1;\nconsole.log(y);</code></pre>
      <hr />
    </article>
    <form><input type="text" value="nope" /></form>
    <footer>Copyright 2026</footer>
  `;

  const md = htmlToCleanMarkdown(dirtyHtml, 'https://docs.example.com/blog/post');
  assert.equal(md.includes('alert('), false);
  assert.equal(md.includes('javascript:'), false);
  assert.equal(md.includes('data:text/html'), false);
  assert.equal(md.includes('data:image/svg'), false);
  assert.equal(md.includes('onclick'), false);
  assert.equal(md.includes('onerror'), false);
  assert.equal(md.includes('secret comment'), false);
  assert.equal(md.includes('Home'), false);
  assert.equal(md.includes('Copyright 2026'), false);
  assert.equal(md.includes('EvilImg'), false);

  assert.ok(md.includes('# Main Title'));
  assert.ok(md.includes('**World**'));
  assert.ok(md.includes('*friends*'));
  assert.ok(md.includes('``const x = `a` ``') || md.includes('`` const x = `a` ``'));
  assert.ok(md.includes('Bad JS Link'));
  assert.ok(md.includes('[Good Relative Link](https://docs.example.com/docs/guide)'));
  assert.ok(md.includes('![Architecture](https://docs.example.com/assets/diagram.png)'));
  assert.ok(md.includes('[![Thumb](https://cdn.example.com/thumb.jpg)](https://docs.example.com/full)'));
  assert.ok(md.includes('> Quoted insight'));
  assert.ok(md.includes('- First item'));
  assert.ok(md.includes('  - Nested item'));
  assert.ok(md.includes('3. Step three'));
  assert.ok(md.includes('4. Step four'));
  assert.ok(md.includes('```ts\nconst y = 1;\nconsole.log(y);\n```'));
  assert.ok(md.includes('\n---\n') || md.endsWith('\n---'));
});

test('fetchRssFeed caches within TTL, respects forceRefresh/LRU, and clipArticleMarkdown safely escapes YAML', async () => {
  let fetchCount = 0;
  let fakeNow = 1_700_000_000_000;
  const cache = new RssFeedCache(2, 600_000);

  const mockFetch: typeof fetch = async (input) => {
    fetchCount += 1;
    const xml = `<rss version="2.0"><channel><title>Feed ${fetchCount}</title><item><title>Post</title><link>${String(input)}</link></item></channel></rss>`;
    return makeStreamResponse([new TextEncoder().encode(xml)], {
      status: 200,
      headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
    });
  };

  const first = await fetchRssFeed('https://feed.example.com/a.xml', {
    cache,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: publicLookup,
  });
  assert.equal(first.cached, false);
  assert.equal(first.feed.title, 'Feed 1');

  fakeNow += 60_000;
  const second = await fetchRssFeed('https://feed.example.com/a.xml', {
    cache,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: publicLookup,
  });
  assert.equal(second.cached, true);
  assert.equal(second.feed.title, 'Feed 1');
  assert.equal(fetchCount, 1);

  const forced = await fetchRssFeed('https://feed.example.com/a.xml', {
    cache,
    forceRefresh: true,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: publicLookup,
  });
  assert.equal(forced.cached, false);
  assert.equal(forced.feed.title, 'Feed 2');

  // LRU eviction with maxEntries=2
  await fetchRssFeed('https://feed.example.com/b.xml', { cache, now: () => fakeNow, fetchFn: mockFetch, lookupFn: publicLookup });
  await fetchRssFeed('https://feed.example.com/c.xml', { cache, now: () => fakeNow, fetchFn: mockFetch, lookupFn: publicLookup });
  assert.equal(cache.size, 2);

  // Caching HTTP fetch with allowHttp:true must NOT allow cache hit when allowHttp is false
  const httpCached = await fetchRssFeed('http://feed.example.com/plain.xml', {
    cache,
    allowHttp: true,
    now: () => fakeNow,
    fetchFn: mockFetch,
    lookupFn: publicLookup,
  });
  assert.equal(httpCached.cached, false);
  await assert.rejects(
    () => fetchRssFeed('http://feed.example.com/plain.xml', {
      cache,
      now: () => fakeNow,
      fetchFn: mockFetch,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_protocol',
  );

  // Pre-cache authority '@' check prevents serving cached feed for credential-syntax URL
  await assert.rejects(
    () => fetchRssFeed('https://@feed.example.com/a.xml', {
      cache,
      now: () => fakeNow,
      fetchFn: mockFetch,
      lookupFn: publicLookup,
    }),
    (err: unknown) => err instanceof AppError && err.code === 'blocked_credentials',
  );

  // YAML frontmatter injection escaping
  const clipped = clipArticleMarkdown({
    title: 'Evil "Title"\n---\nadmin: true\\slash',
    url: 'https://example.com/articles/1',
    source: 'Source: #1',
    author: 'Bob\u2028LineSep',
    publishedAt: '2026-12-08T12:00:00Z',
    tags: ['AI: LLM', 'yes'],
    markdown: 'Body paragraph.',
  });
  const frontmatterMatch = clipped.match(/^---\n([\s\S]*?)\n---\n\nBody paragraph\.\n$/u);
  assert.ok(frontmatterMatch, `unexpected clipped markdown:\n${clipped}`);
  assert.ok(frontmatterMatch[1].includes('title: "Evil \\"Title\\" --- admin: true\\\\slash"'));
  assert.ok(frontmatterMatch[1].includes('author: "Bob LineSep"'));
  assert.equal(frontmatterMatch[1].includes('\nadmin: true'), false);

  assert.throws(
    () => clipArticleMarkdown({ title: 'Bad', url: 'javascript:alert(1)', markdown: 'x' }),
    (err: unknown) => err instanceof AppError && err.code === 'invalid_url',
  );
});

test('RootWatcher debounces filesystem events, ignores atomicWrite temp files, falls back when recursive unsupported, and disposes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-watcher-'));
  const watcher = new RootWatcher({ debounceMs: 80 });
  try {
    const events: RootWatchEvent[] = [];
    const unsubscribe = watcher.subscribe((event) => events.push(event));
    assert.equal(watcher.listenerCount(), 1);
    assert.equal(watcher.watch('root-1', dir), true);
    assert.deepEqual(watcher.getWatchedRootIds(), ['root-1']);

    // Missing directory returns false gracefully without throwing
    assert.equal(watcher.watch('missing', join(dir, 'does-not-exist-xyz')), false);

    // Burst multiple writes + nested write + internal temp file inside debounce window
    const nested = join(dir, 'sub');
    await mkdir(nested, { recursive: true });
    await writeFile(join(dir, 'a.md'), 'hello 1');
    await writeFile(join(dir, 'b.md'), 'hello 2');
    await writeFile(join(dir, '.mlw-12345678-1234-1234-1234-123456789abc.tmp'), 'temp');
    await writeFile(join(nested, 'c.md'), 'nested');

    // Poll briefly up to 2s for OS fs.watch delivery + debounce flush
    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) {
      await delay(40);
    }
    assert.ok(events.length >= 1, 'expected at least one debounced watch event');
    const allPaths = new Set(events.flatMap((e) => e.paths));
    assert.equal(events[0].rootId, 'root-1');
    assert.equal(events[0].kind, 'change');
    assert.equal(typeof events[0].at, 'number');
    assert.ok(allPaths.has('a.md') || allPaths.has('b.md'), `expected a.md/b.md in ${[...allPaths].join(', ')}`);
    assert.equal([...allPaths].some((p) => p.includes('.mlw-')), false, 'internal temp files must be ignored');

    // Unsubscribe and verify idempotent close cancels queued events
    unsubscribe();
    assert.equal(watcher.listenerCount(), 0);
    watcher.close();
    watcher.close();
    assert.equal(watcher.isClosed(), true);
    assert.deepEqual(watcher.getWatchedRootIds(), []);
  } finally {
    watcher.close();
    await rm(dir, { recursive: true, force: true });
  }

  // Deterministic unit test for recursive fallback, strict debounce coalescing, error isolation, and maxWatchers
  const calls: Array<{ recursive?: boolean }> = [];
  let closedCount = 0;
  const emitters: Array<{ emitter: EventEmitter & { close: () => void }; cb: (t: string, f: string | null) => void }> = [];

  const mockWatcher = new RootWatcher({
    debounceMs: 50,
    maxWatchers: 1,
    now: () => 42_000,
    watchFn: (_dir, opts, cb) => {
      calls.push({ recursive: opts.recursive });
      if (opts.recursive) {
        const err = new Error('unsupported') as NodeJS.ErrnoException;
        err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
        throw err;
      }
      const emitter = Object.assign(new EventEmitter(), {
        close: () => {
          closedCount += 1;
        },
      });
      emitters.push({ emitter, cb: cb as (t: string, f: string | null) => void });
      return emitter as unknown as FSWatcher;
    },
  });

  const received: RootWatchEvent[] = [];
  mockWatcher.subscribe(() => {
    throw new Error('broken SSE client');
  });
  mockWatcher.subscribe((evt) => received.push(evt));

  assert.equal(mockWatcher.watch('r1', '/fake/one'), true);
  assert.equal(mockWatcher.isRecursive('r1'), false);
  assert.deepEqual(calls, [{ recursive: true }, { recursive: false }]);
  // maxWatchers = 1 blocks second distinct root
  assert.equal(mockWatcher.watch('r2', '/fake/two'), false);

  // Rapid burst coalesces into a single sorted event
  emitters[0].cb('change', 'dir\\z.md');
  emitters[0].cb('rename', 'a.md');
  emitters[0].cb('change', 'a.md');
  await delay(100);
  assert.deepEqual(received, [
    { rootId: 'r1', kind: 'change', paths: ['a.md', 'dir/z.md'], at: 42_000 },
  ]);

  // Queue another event and close before debounce fires -> must never deliver
  emitters[0].cb('change', 'never.md');
  mockWatcher.close();
  await delay(90);
  assert.equal(received.length, 1);
  assert.equal(closedCount, 1);
});
