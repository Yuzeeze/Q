'use strict';

const net = require('node:net');

const LOOPBACK_PROXY_BYPASS_RULES = '127.0.0.1;localhost;[::1];<local>';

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

function isAllowedExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function isAllowedThirdPartyNavigationUrl(rawUrl) {
  if (!isAllowedExternalUrl(rawUrl)) return false;
  return !isBlockedThirdPartyUrl(rawUrl).blocked;
}

function isTrustedShellOrigin(rawUrl, trustedOrigin) {
  try {
    return new URL(rawUrl).origin === trustedOrigin;
  } catch {
    return false;
  }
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
  isBlockedThirdPartyUrl,
  isAllowedExternalUrl,
  isAllowedThirdPartyNavigationUrl,
  isTrustedShellOrigin,
  assertTrustedIpcSender,
};
