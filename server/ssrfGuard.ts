import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { AppError } from './filesystem.ts';
import { readResponseBody } from './responseBody.ts';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_ALLOWED_REDIRECTS = 10;
const MAX_URL_LENGTH = 4096;
const DEFAULT_USER_AGENT = 'MyLearningWorkspace/1.0 (+public-feed-reader)';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'wpad',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.localhost.localdomain',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
] as const;

export interface LookupAddress {
  address: string;
  family?: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly LookupAddress[]>;

export interface AssertPublicUrlOptions {
  allowHttp?: boolean;
  allowedHosts?: ReadonlySet<string>;
  lookupFn?: DnsLookupFn;
  signal?: AbortSignal;
}

export interface ResolvedPublicAddress {
  address: string;
  family: 4 | 6;
}

export interface VerifiedPublicUrl {
  url: URL;
  addresses: string[];
  resolved: readonly ResolvedPublicAddress[];
}

export interface FetchSafePublicOptions {
  allowHttp?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  userAgent?: string;
  allowedHosts?: ReadonlySet<string>;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
  text: string;
  redirectChainHosts: string[];
}

interface ParsedIp {
  family: 4 | 6;
  canonical: string;
  ipv4?: number;
  ipv6?: Uint16Array;
}

function parseStrictIpv4(raw: string): number | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function formatIpv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

function formatIpv6(groups: Uint16Array): string {
  return Array.from(groups, (group) => group.toString(16)).join(':');
}

function parseStrictIpv6(raw: string): Uint16Array | null {
  if (!raw || raw.includes('%')) return null;
  let input = raw;
  if (input.startsWith('[') || input.endsWith(']')) {
    if (!(input.startsWith('[') && input.endsWith(']'))) return null;
    input = input.slice(1, -1);
  }
  if (!input || !input.includes(':')) return null;

  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  if (tail.includes('.')) {
    const embedded = parseStrictIpv4(tail);
    if (embedded === null) return null;
    const hi = ((embedded >>> 16) & 0xffff).toString(16);
    const lo = (embedded & 0xffff).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return [];
    const tokens = segment.split(':');
    const numbers: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-fA-F]{1,4}$/u.test(token)) return null;
      numbers.push(Number.parseInt(token, 16));
    }
    return numbers;
  };

  const left = parseGroups(halves[0]);
  if (left === null) return null;

  const groups = new Uint16Array(8);
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    for (let i = 0; i < 8; i += 1) groups[i] = left[i];
    return groups;
  }

  const right = parseGroups(halves[1]);
  if (right === null) return null;
  // RFC 4291: "::" must compress at least one 16-bit group.
  if (left.length + right.length >= 8) return null;

  for (let i = 0; i < left.length; i += 1) groups[i] = left[i];
  const rightOffset = 8 - right.length;
  for (let i = 0; i < right.length; i += 1) groups[rightOffset + i] = right[i];
  return groups;
}

function parseIp(raw: string): ParsedIp | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return null;
  const ipv4 = parseStrictIpv4(trimmed);
  if (ipv4 !== null) {
    return { family: 4, canonical: formatIpv4(ipv4), ipv4 };
  }
  const ipv6 = parseStrictIpv6(trimmed);
  if (ipv6 !== null) {
    // Unwrap IPv4-mapped IPv6 (::ffff:0:0/96) to its exact IPv4 representation for socket parity.
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff
    ) {
      const mapped = ((ipv6[6] << 16) | ipv6[7]) >>> 0;
      return { family: 4, canonical: formatIpv4(mapped), ipv4: mapped };
    }
    return { family: 6, canonical: formatIpv6(ipv6), ipv6 };
  }
  return null;
}

function isBlockedIpv4Number(v: number): boolean {
  const first = v >>> 24;
  const firstTwo = v >>> 16;
  const firstThree = v >>> 8;
  // 0.0.0.0/8 ("this network", RFC 1122)
  if (first === 0) return true;
  // 10.0.0.0/8 (private, RFC 1918)
  if (first === 10) return true;
  // 100.64.0.0/10 (CGNAT / shared address space, RFC 6598)
  if (((v & 0xffc0_0000) >>> 0) === 0x6440_0000) return true;
  // 127.0.0.0/8 (loopback, RFC 1122)
  if (first === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata, RFC 3927)
  if (firstTwo === 0xa9fe) return true;
  // 172.16.0.0/12 (private, RFC 1918)
  if (((v & 0xfff0_0000) >>> 0) === 0xac10_0000) return true;
  // 192.0.0.0/24 (IETF protocol assignments, RFC 6890)
  if (firstThree === 0xc00000) return true;
  // 192.0.2.0/24 (TEST-NET-1, RFC 5737)
  if (firstThree === 0xc00002) return true;
  // 192.88.99.0/24 (deprecated 6to4 relay anycast, RFC 7526)
  if (firstThree === 0xc05863) return true;
  // 192.168.0.0/16 (private, RFC 1918)
  if (firstTwo === 0xc0a8) return true;
  // 198.18.0.0/15 (benchmarking, RFC 2544)
  if (((v & 0xfffe_0000) >>> 0) === 0xc612_0000) return true;
  // 198.51.100.0/24 (TEST-NET-2, RFC 5737)
  if (firstThree === 0xc63364) return true;
  // 203.0.113.0/24 (TEST-NET-3, RFC 5737)
  if (firstThree === 0xcb0071) return true;
  // 224.0.0.0/4 (multicast, RFC 5771) and 240.0.0.0/4 (reserved + broadcast 255.255.255.255)
  if ((v >>> 28) >= 0xe) return true;
  return false;
}

function isBlockedIpv6Groups(g: Uint16Array): boolean {
  // Only IANA Global Unicast (2000::/3) is globally routable. Blocking everything outside
  // 2000::/3 rejects ::/128, ::1/128, ::/96 (IPv4-compatible such as ::127.0.0.1),
  // ::ffff:0:0:0/96 (SIIT), 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 100::/64 (discard),
  // 100:0:0:1::/64 (RFC 9780 dummy), 5f00::/16 (RFC 9602 SRv6 SIDs), fc00::/7 (ULA),
  // fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast), and unallocated space.
  // (::ffff:0:0/96 IPv4-mapped is unwrapped in parseIp and evaluated via isBlockedIpv4Number.)
  if ((g[0] & 0xe000) !== 0x2000) return true;
  // 2001:0000::/23 (IETF protocol assignments, RFC 2928 / IANA special-purpose:
  // Teredo 2001::/32, benchmarking 2001:2::/48, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28,
  // DETs 2001:30::/28, and unassigned 2001:100::/24).
  if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0) return true;
  // 2001:db8::/32 (documentation, RFC 3849)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 2002::/16 (deprecated 6to4 embedding IPv4, RFC 3056 / RFC 7526)
  if (g[0] === 0x2002) return true;
  // 3fff::/20 (documentation, RFC 9637)
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true;
  return false;
}

/**
 * Fail-closed IP classifier. Returns `true` for loopback, private, link-local,
 * CGNAT, multicast, broadcast, documentation, tunneling, reserved, IPv4-mapped /
 * IPv4-compatible restricted addresses, and any malformed/unparseable IP string.
 */
export function isBlockedIp(ip: string): boolean {
  const parsed = parseIp(ip);
  if (!parsed) return true;
  if (parsed.ipv4 !== undefined) return isBlockedIpv4Number(parsed.ipv4);
  if (parsed.ipv6 !== undefined) return isBlockedIpv6Groups(parsed.ipv6);
  return true;
}

function normalizeHostname(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let host = raw.toLowerCase();
  if (!host || /[\x00-\x20\x7f%]/u.test(host)) return null;
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) return null;
    host = host.slice(1, -1);
  }
  if (host.endsWith('..')) return null;
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host || null;
}

/**
 * Checks whether a hostname targets local/internal infrastructure (`.localhost`,
 * `.local`, `.internal`, `localhost`, metadata aliases, or single-label names).
 */
export function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  // Reject IP-like or invalid multi-dot / empty-label / single-label hostnames.
  const asIp = parseIp(normalized);
  if (asIp) return isBlockedIp(normalized);
  if (!normalized.includes('.')) return true;
  const labels = normalized.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) {
      return true;
    }
  }
  return false;
}

function authorityHasAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const authorityStart = schemeEnd + 3;
  let authorityEnd = rawUrl.length;
  for (const delimiter of ['/', '?', '#', '\\']) {
    const idx = rawUrl.indexOf(delimiter, authorityStart);
    if (idx !== -1 && idx < authorityEnd) authorityEnd = idx;
  }
  return rawUrl.slice(authorityStart, authorityEnd).includes('@');
}

function isHostInAllowlist(normalizedHost: string, allowedHosts: ReadonlySet<string>): boolean {
  for (const entry of allowedHosts) {
    const candidate = normalizeHostname(entry);
    if (candidate && candidate === normalizedHost) return true;
  }
  return false;
}

const defaultLookup: DnsLookupFn = (hostname, options) => dnsLookup(hostname, options);

/**
 * Validates that `rawUrl` uses an allowed scheme (`https:` by default), contains
 * no embedded credentials, uses only standard default ports (`443` / `80`), passes
 * hostname restrictions, and that EVERY resolved A/AAAA record is a public IP.
 */
export async function assertPublicUrl(
  rawUrl: string,
  options: AssertPublicUrlOptions = {},
): Promise<VerifiedPublicUrl> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new AppError(400, 'invalid_url', '网址无效或长度超出限制。');
  }
  if (/[\x00-\x1f\x7f]/u.test(rawUrl)) {
    throw new AppError(400, 'invalid_url', '网址包含非法控制字符。');
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError(400, 'invalid_url', '网址格式无效。');
  }

  const allowHttp = options.allowHttp === true;
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new AppError(400, 'blocked_protocol', '仅允许访问安全的公开 HTTPS/HTTP 地址。');
  }

  if (url.username !== '' || url.password !== '' || authorityHasAtSign(rawUrl)) {
    throw new AppError(400, 'blocked_credentials', '网址不能包含认证凭据。');
  }

  // WHATWG URL normalizes default ports (443 for https:, 80 for http:) to "".
  if (url.port !== '') {
    throw new AppError(400, 'blocked_port', '仅允许使用标准端口（443 / 80）。');
  }

  const rawHostname = url.hostname;
  const isBracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']');
  const normalizedHost = normalizeHostname(rawHostname);
  if (!normalizedHost) {
    throw new AppError(400, 'invalid_url', '目标主机名无效。');
  }

  if (options.allowedHosts && !isHostInAllowlist(normalizedHost, options.allowedHosts)) {
    throw new AppError(403, 'host_not_allowed', '目标域名不在允许访问的范围内。');
  }

  const literalIp = parseIp(normalizedHost);
  if (isBracketed || literalIp) {
    if (!literalIp || isBlockedIp(normalizedHost)) {
      throw new AppError(403, 'blocked_ip', '禁止访问内网、回环或保留 IP 地址。');
    }
    const resolved: ResolvedPublicAddress[] = [{ address: literalIp.canonical, family: literalIp.family }];
    return { url, addresses: [literalIp.canonical], resolved };
  }

  if (isBlockedHostname(normalizedHost)) {
    throw new AppError(403, 'blocked_host', '禁止访问本地或内网域名。');
  }

  const lookupFn = options.lookupFn ?? defaultLookup;
  const signal = options.signal;
  const abortError = () =>
    signal?.reason instanceof AppError
      ? signal.reason
      : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。');
  if (signal?.aborted) {
    throw abortError();
  }

  let records: readonly LookupAddress[];
  try {
    const lookupPromise = lookupFn(normalizedHost, { all: true, verbatim: true });
    if (signal) {
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      // Prevent unhandled rejection if the request deadline fires before DNS settles.
      lookupPromise.catch(() => undefined);
      try {
        records = await Promise.race([lookupPromise, abortPromise]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    } else {
      records = await lookupPromise;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'dns_resolution_failed', '无法解析目标域名。');
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new AppError(502, 'dns_resolution_failed', '目标域名未返回任何有效 IP 地址。');
  }

  const seen = new Set<string>();
  const resolved: ResolvedPublicAddress[] = [];
  for (const record of records) {
    const parsed = typeof record?.address === 'string' ? parseIp(record.address) : null;
    if (!parsed || isBlockedIp(record.address)) {
      throw new AppError(403, 'blocked_ip', '目标域名解析到受限的内网或保留 IP 地址。');
    }
    if (!seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      resolved.push({ address: parsed.canonical, family: parsed.family });
    }
  }

  return {
    url,
    addresses: resolved.map((entry) => entry.address),
    resolved,
  };
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function parseContentLength(header: string | string[] | null | undefined): number | null {
  if (header === null || header === undefined) return null;
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function decodeTextPayload(bytes: Uint8Array, contentType: string): string {
  const headerCharset = contentType.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/iu)?.[1];
  let label = headerCharset?.toLowerCase();
  if (!label) {
    // Peek ASCII header for XML encoding declaration (e.g. <?xml version="1.0" encoding="gb2312"?>).
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 256))).toString('latin1');
    const xmlEncoding = head.match(/^<\?xml[^>]{0,200}encoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/iu)?.[1];
    label = xmlEncoding?.toLowerCase() ?? 'utf-8';
  }
  const normalized = label === 'gbk' || label === 'gb2312' ? 'gb18030' : label;
  try {
    return new TextDecoder(normalized).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function readNodeStreamBounded(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const tooLarge = () => new AppError(413, 'response_too_large', '远程响应体积超过安全上限。');

  const rawEncoding = response.headers['content-encoding'];
  const encodingHeader = Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? '');
  const encoding = encodingHeader.trim().toLowerCase();
  if (encoding.includes(',')) {
    response.destroy();
    throw new AppError(502, 'unsupported_encoding', '不支持多层嵌套的响应压缩编码。');
  }

  let decoder: ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress> | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoder = createGunzip();
  } else if (encoding === 'deflate') {
    decoder = createInflate();
  } else if (encoding === 'br') {
    decoder = createBrotliDecompress();
  } else if (encoding !== '' && encoding !== 'identity') {
    response.destroy();
    throw new AppError(502, 'unsupported_encoding', '不支持的响应压缩编码。');
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let rawBytes = 0;
    let decodedBytes = 0;
    const chunks: Buffer[] = [];

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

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
      // Always tear down incomplete upstream responses (e.g. deflate/brotli stream with
      // trailing bytes emitting early decoder `end`) so sockets can never leak.
      if (!response.complete && !response.destroyed) {
        response.destroy();
      }
      if (decoder && !decoder.destroyed) {
        decoder.destroy();
      }
      resolve(new Uint8Array(Buffer.concat(chunks, decodedBytes)));
    };

    const onAbort = () => {
      const reason = signal.reason;
      fail(reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const output: Readable = decoder ?? response;

    response.on('error', fail);
    response.on('aborted', () => fail(new AppError(502, 'upstream_aborted', '远程连接在读取完成前中断。')));
    response.on('close', () => {
      if (!settled && !response.complete) {
        fail(new AppError(502, 'upstream_aborted', '远程连接在读取完成前中断。'));
      }
    });

    if (decoder) {
      // Bound BOTH compressed wire bytes and decompressed output bytes to defeat zip bombs.
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        rawBytes += chunk.length;
        if (rawBytes > maxBytes) {
          fail(tooLarge());
          return;
        }
        if (!decoder.write(chunk)) {
          response.pause();
        }
      });
      decoder.on('drain', () => {
        if (!settled) response.resume();
      });
      response.on('end', () => {
        if (!settled) decoder.end();
      });
      decoder.on('error', () => fail(new AppError(502, 'invalid_compressed_body', '远程压缩内容无法解压。')));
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
        fail(new AppError(502, 'upstream_aborted', '远程连接在读取完成前中断。'));
        return;
      }
      succeed();
    });
  });
}

interface HopResponse {
  status: number;
  contentType: string;
  location: string | null;
  readBody: () => Promise<Uint8Array>;
  discard: () => Promise<void>;
}

/**
 * Issues a single HTTP/HTTPS GET pinned to the pre-validated IP addresses returned
 * by `assertPublicUrl` via Node's custom `lookup` hook, preserving full TLS SNI and
 * certificate verification while closing the DNS-rebinding TOCTOU window.
 */
async function requestPinned(
  verified: VerifiedPublicUrl,
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<HopResponse> {
  const { url, resolved } = verified;
  const expectedHost = normalizeHostname(url.hostname);
  if (!expectedHost) {
    throw new AppError(400, 'invalid_url', '目标主机名无效。');
  }
  const isIpLiteral = parseIp(expectedHost) !== null;
  const isHttps = url.protocol === 'https:';

  const pinnedLookup: LookupFunction = (requestedHost, lookupOptions, callback) => {
    const normalizedRequested = normalizeHostname(requestedHost);
    if (normalizedRequested !== expectedHost) {
      callback(new AppError(403, 'dns_mismatch', '连接目标主机与已校验域名不一致。'), '', 4);
      return;
    }
    if (lookupOptions.all) {
      callback(
        null,
        resolved.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    const chosen =
      lookupOptions.family === 4 || lookupOptions.family === 6
        ? resolved.find((entry) => entry.family === lookupOptions.family)
        : resolved[0];
    if (!chosen) {
      callback(new AppError(502, 'dns_family_mismatch', '未找到匹配协议族的已校验 IP 地址。'), '', 4);
      return;
    }
    callback(null, chosen.address, chosen.family);
  };

  return new Promise<HopResponse>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      const reason = signal.reason;
      const err = reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。');
      req.destroy(err);
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    if (signal.aborted) {
      const reason = signal.reason;
      reject(reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。'));
      return;
    }

    const targetHost = isIpLiteral ? resolved[0].address : expectedHost;
    const requestHeaders: Record<string, string> = {
      ...headers,
      Host: isIpLiteral && resolved[0].family === 6 ? `[${targetHost}]` : targetHost,
      Connection: 'close',
      'Accept-Encoding': 'gzip, deflate, br',
    };

    const requestPath = `${url.pathname || '/'}${url.search}`;
    const commonOptions = {
      hostname: targetHost,
      port: isHttps ? 443 : 80,
      path: requestPath,
      method: 'GET',
      headers: requestHeaders,
      agent: false as const,
      lookup: pinnedLookup,
    };

    const req = isHttps
      ? httpsRequest({
          ...commonOptions,
          rejectUnauthorized: true,
          ...(isIpLiteral ? {} : { servername: expectedHost }),
        })
      : httpRequest(commonOptions);

    signal.addEventListener('abort', onAbort, { once: true });

    req.on('socket', (socket) => {
      socket.once('connect', () => {
        if (socket.remoteAddress && isBlockedIp(socket.remoteAddress)) {
          req.destroy(new AppError(403, 'blocked_ip', '实际连接到了受限 IP 地址，已中止请求。'));
        }
      });
    });

    req.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (error instanceof AppError) {
        reject(error);
      } else {
        reject(new AppError(502, 'fetch_failed', '无法连接到远程来源。'));
      }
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
        reject(new AppError(403, 'blocked_ip', '实际连接到了受限 IP 地址，已中止请求。'));
        return;
      }

      const rawLocation = res.headers.location;
      if (Array.isArray(rawLocation)) {
        settled = true;
        res.destroy();
        reject(new AppError(502, 'invalid_redirect', '远程响应包含重复的重定向目标。'));
        return;
      }

      const contentLength = parseContentLength(res.headers['content-length']);
      const status = res.statusCode ?? 0;
      const rawType = res.headers['content-type'];
      const contentType = Array.isArray(rawType) ? (rawType[0] ?? '') : (rawType ?? '');

      settled = true;
      resolve({
        status,
        contentType,
        location: rawLocation ?? null,
        discard: async () => {
          res.destroy();
        },
        readBody: async () => {
          if (status === 204 || status === 304) {
            res.destroy();
            return new Uint8Array(0);
          }
          if (contentLength !== null && contentLength > maxBytes) {
            res.destroy();
            throw new AppError(413, 'response_too_large', '远程响应体积超过安全上限。');
          }
          return readNodeStreamBounded(res, maxBytes, signal);
        },
      });
    });

    req.end();
  });
}

async function requestWithCustomFetch(
  fetchFn: typeof fetch,
  verified: VerifiedPublicUrl,
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<HopResponse> {
  let response: Response;
  try {
    response = await fetchFn(verified.url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers,
      signal,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted) {
      const reason = signal.reason;
      throw reason instanceof AppError ? reason : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。');
    }
    throw new AppError(502, 'fetch_failed', '无法连接到远程来源。');
  }

  const status = response.status;
  const contentType = response.headers.get('content-type') ?? '';
  const location = response.headers.get('location');
  const contentLength = parseContentLength(response.headers.get('content-length'));

  return {
    status,
    contentType,
    location,
    discard: async () => {
      await response.body?.cancel().catch(() => undefined);
    },
    readBody: async () => {
      if (status === 204 || status === 304 || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return new Uint8Array(0);
      }
      if (contentLength !== null && contentLength > maxBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new AppError(413, 'response_too_large', '远程响应体积超过安全上限。');
      }
      const abortError = () =>
        signal.reason instanceof AppError
          ? signal.reason
          : new AppError(504, 'fetch_aborted', '远程请求已取消或超时。');
      if (signal.aborted) {
        await response.body.cancel().catch(() => undefined);
        throw abortError();
      }
      let onAbort: (() => void) | undefined;
      const bodyStream = response.body;
      const readPromise = readResponseBody(
        bodyStream,
        maxBytes,
        () => new AppError(413, 'response_too_large', '远程响应体积超过安全上限。'),
      );
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      // Prevent unhandled rejection if abort wins the race before reader settles.
      readPromise.catch(() => undefined);
      let buffer: Buffer;
      try {
        buffer = await Promise.race([readPromise, abortPromise]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    },
  };
}

/**
 * Performs an SSRF-hardened GET request: validates the initial URL and every manual
 * redirect hop against `assertPublicUrl`, pins resolved IPs when using Node's native
 * HTTP(S) transport, streams with a strict `maxBytes` cap (default 2 MiB), omits
 * credentials, blocks `https:` -> `http:` downgrades, and cleans up all timers.
 */
export async function fetchSafePublic(
  rawUrl: string,
  options: FetchSafePublicOptions = {},
): Promise<SafeFetchResult> {
  const maxBytes = clampInteger(options.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_ALLOWED_BYTES);
  const timeoutMs = clampInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxRedirects = clampInteger(options.maxRedirects, DEFAULT_MAX_REDIRECTS, 0, MAX_ALLOWED_REDIRECTS);

  const headers: Record<string, string> = {
    Accept: options.accept ?? 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.1',
    'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
  };

  const controller = new AbortController();
  const timeoutError = new AppError(504, 'fetch_timeout', '远程请求超时，请稍后重试。');
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);

  const externalSignal = options.signal;
  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof AppError
        ? externalSignal.reason
        : new AppError(499, 'fetch_aborted', '远程请求已取消。'),
    );
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    let currentUrl = rawUrl;
    let allowHttpForHop = options.allowHttp === true;
    const redirectChainHosts: string[] = [];

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const verified = await assertPublicUrl(currentUrl, {
        allowHttp: allowHttpForHop,
        allowedHosts: options.allowedHosts,
        lookupFn: options.lookupFn,
        signal: controller.signal,
      });
      redirectChainHosts.push(verified.url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, ''));

      // Prevent protocol downgrade from HTTPS to HTTP on subsequent redirect hops.
      if (verified.url.protocol === 'https:') {
        allowHttpForHop = false;
      }

      const response = options.fetchFn
        ? await requestWithCustomFetch(options.fetchFn, verified, headers, maxBytes, controller.signal)
        : await requestPinned(verified, headers, maxBytes, controller.signal);

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.discard();
        if (hop >= maxRedirects) {
          throw new AppError(502, 'too_many_redirects', '远程重定向次数超过安全上限。');
        }
        if (!response.location) {
          throw new AppError(502, 'invalid_redirect', '远程重定向缺少 Location 响应头。');
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(response.location, verified.url);
        } catch {
          throw new AppError(502, 'invalid_redirect', '远程重定向地址无效。');
        }
        currentUrl = nextUrl.href;
        continue;
      }

      const bytes = await response.readBody();
      const text = decodeTextPayload(bytes, response.contentType);
      return {
        url: verified.url.href,
        status: response.status,
        contentType: response.contentType,
        bytes,
        text,
        redirectChainHosts,
      };
    }

    throw new AppError(502, 'too_many_redirects', '远程重定向次数超过安全上限。');
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
