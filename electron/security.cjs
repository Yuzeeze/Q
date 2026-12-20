'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');

const LOOPBACK_PROXY_BYPASS_RULES = '127.0.0.1;localhost;[::1];<local>';

/**
 * Derives a deterministic high loopback port in [41000, 49000) from the workspace data directory
 * so Chromium keeps a stable origin (and therefore preserves localStorage preferences such as
 * Studio fonts, layout widths, and theme) across Electron desktop restarts.
 * Callers fall back to ephemeral port 0 if the preferred port is occupied.
 */
function deriveStableLoopbackPort(dataDirectory) {
  const normalized = path.resolve(String(dataDirectory || '')).toLowerCase();
  const digest = crypto.createHash('sha256').update(normalized).digest();
  return 41000 + (digest.readUInt32BE(0) % 8000);
}

function isPrivateIpv4Parts(parts) {
  return (
    parts[0] === 127 // 127.0.0.0/8 loopback
    || parts[0] === 0 // 0.0.0.0/8
    || parts[0] === 10 // 10.0.0.0/8
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 169 && parts[1] === 254) // link-local / cloud metadata
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) // CGNAT
  );
}

/**
 * Network-layer defense-in-depth for third-party web partitions.
 * Blocks loopback, RFC1918 private IPs, link-local, IPv4-mapped IPv6, and unsafe protocols.
 * Relies on WHATWG URL normalization (canonicalizes 0x7f000001, 2130706433, 0177.0.0.1, [::ffff:127.0.0.1]).
 */
function isBlockedThirdPartyUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { blocked: true, reason: 'invalid_url' };
  }

  const proto = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'ws:', 'wss:', 'blob:', 'data:'].includes(proto)) {
    return { blocked: true, reason: `blocked_protocol:${proto}` };
  }
  if (proto === 'blob:' || proto === 'data:') {
    return { blocked: false };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { blocked: true, reason: 'empty_host' };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { blocked: true, reason: 'localhost_hostname' };
  }

  if (net.isIPv4(host)) {
    const parts = host.split('.').map(Number);
    if (isPrivateIpv4Parts(parts)) {
      return { blocked: true, reason: `private_ipv4:${host}` };
    }
  }

  if (net.isIPv6(host)) {
    if (
      host === '::1'
      || host === '::'
      || host.startsWith('fe80:')
      || host.startsWith('fc')
      || host.startsWith('fd')
    ) {
      return { blocked: true, reason: `private_ipv6:${host}` };
    }
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const parts = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
      if (isPrivateIpv4Parts(parts)) {
        return { blocked: true, reason: `private_ipv4_mapped_v6:${host}` };
      }
    }
    const mappedDotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDotted && net.isIPv4(mappedDotted[1])) {
      const parts = mappedDotted[1].split('.').map(Number);
      if (isPrivateIpv4Parts(parts)) {
        return { blocked: true, reason: `private_ipv4_mapped_v6:${host}` };
      }
    }
  }

  return { blocked: false };
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'obsidian:', 'vscode:']);
const EXTERNAL_APP_PROTOCOLS = new Set(['obsidian:', 'vscode:']);

function isAllowedExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
}

function isExternalAppProtocolUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return EXTERNAL_APP_PROTOCOLS.has(parsed.protocol);
}

function isAllowedThirdPartyNavigationUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return !isBlockedThirdPartyUrl(rawUrl).blocked;
}

function isTrustedShellOrigin(rawUrl, trustedOrigin) {
  if (!rawUrl || !trustedOrigin) return false;
  try {
    return new URL(rawUrl).origin === trustedOrigin;
  } catch {
    return false;
  }
}

function isTrustedShellSubframeUrl(rawUrl, trustedOrigin) {
  if (!rawUrl) return false;
  if (rawUrl === 'about:blank') return true;
  if (!trustedOrigin) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === trustedOrigin && parsed.pathname === '/plugin-runtime';
  } catch {
    return false;
  }
}

function stripHeaderCaseInsensitive(headers, targetLowerName) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLowerName) continue;
    out[key] = value;
  }
  return out;
}

function getHeaderCaseInsensitive(headers, targetLowerName) {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLowerName) return value;
  }
  return undefined;
}

/**
 * Strictly determines whether Electron main process may inject X-MLW-Token into a request.
 * Enforces: trusted WebContents, mainFrame-only (rejects subframes/iframes), trusted shell URL,
 * exact initiatorOrigin, exact Origin/Sec-Fetch-Site/Referer headers, exact target origin,
 * /api/ path scope, and explicit denial on any redirected request.
 */
function evaluateDesktopTokenInjection(details, context) {
  if (!context || !context.trustedOrigin || !context.desktopToken || !context.shellWebContentsId) {
    return { inject: false, reason: 'missing_context' };
  }
  if (!details || typeof details !== 'object') {
    return { inject: false, reason: 'missing_details' };
  }
  if (context.wasRedirected) {
    return { inject: false, reason: 'redirected_request_denied' };
  }
  if (details.webContentsId !== context.shellWebContentsId) {
    return { inject: false, reason: 'untrusted_webcontents' };
  }
  if (!isTrustedShellOrigin(context.shellCurrentUrl, context.trustedOrigin)) {
    return { inject: false, reason: 'untrusted_shell_url' };
  }

  const frame = details.frame;
  const mainFrame = context.shellMainFrame;
  if (!frame || !mainFrame) {
    return { inject: false, reason: 'missing_frame' };
  }
  const sameMainFrame = frame === mainFrame
    || (
      typeof frame.processId === 'number'
      && typeof frame.routingId === 'number'
      && frame.processId === mainFrame.processId
      && frame.routingId === mainFrame.routingId
    );
  if (!sameMainFrame || (frame.parent !== undefined && frame.parent !== null)) {
    return { inject: false, reason: 'subframe_rejected' };
  }
  if (!isTrustedShellOrigin(frame.url, context.trustedOrigin)) {
    return { inject: false, reason: 'untrusted_frame_url' };
  }
  if (frame.origin && frame.origin !== context.trustedOrigin) {
    return { inject: false, reason: 'untrusted_frame_origin' };
  }

  // Electron 45+ exposes initiatorOrigin; reject missing, opaque ('null'), or cross-origin initiators
  if (typeof details.initiatorOrigin !== 'string' || details.initiatorOrigin !== context.trustedOrigin) {
    return { inject: false, reason: 'untrusted_initiator_origin' };
  }

  const originHeader = getHeaderCaseInsensitive(details.requestHeaders, 'origin');
  if (originHeader !== undefined && originHeader !== context.trustedOrigin) {
    return { inject: false, reason: 'untrusted_origin_header' };
  }

  const secFetchSite = getHeaderCaseInsensitive(details.requestHeaders, 'sec-fetch-site');
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
    return { inject: false, reason: 'untrusted_sec_fetch_site' };
  }

  if (details.referrer && !isTrustedShellOrigin(details.referrer, context.trustedOrigin)) {
    return { inject: false, reason: 'untrusted_referrer' };
  }

  if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
    return { inject: false, reason: 'navigation_resource_denied' };
  }

  let parsed;
  try {
    parsed = new URL(details.url);
  } catch {
    return { inject: false, reason: 'invalid_target_url' };
  }
  if (parsed.origin !== context.trustedOrigin) {
    return { inject: false, reason: 'untrusted_target_origin' };
  }
  if (!parsed.pathname.startsWith('/api/')) {
    return { inject: false, reason: 'non_api_path' };
  }

  return { inject: true, reason: 'ok' };
}

function assertTrustedIpcSender(event, shellWebContents, trustedOrigin) {
  if (!shellWebContents || event.senderFrame !== shellWebContents.mainFrame) {
    throw new Error('Untrusted IPC sender frame rejected');
  }
  const frameUrl = event.senderFrame.url || '';
  if (!isTrustedShellOrigin(frameUrl, trustedOrigin)) {
    throw new Error('Untrusted IPC sender origin rejected');
  }
}

module.exports = {
  LOOPBACK_PROXY_BYPASS_RULES,
  deriveStableLoopbackPort,
  isBlockedThirdPartyUrl,
  isAllowedExternalUrl,
  isExternalAppProtocolUrl,
  isAllowedThirdPartyNavigationUrl,
  isTrustedShellOrigin,
  isTrustedShellSubframeUrl,
  stripHeaderCaseInsensitive,
  evaluateDesktopTokenInjection,
  assertTrustedIpcSender,
};
