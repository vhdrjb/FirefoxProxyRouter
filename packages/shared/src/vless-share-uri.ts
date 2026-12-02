import net from 'node:net';
import type { StreamSecurity, StreamTransport } from './v2ray.js';

/**
 * Parsing and validation for client-side `vless://` share URIs — the exact links a
 * panel exports for v2rayNG / Xray clients.
 *
 * The validation mirrors Xray-core's client-side rule (since core v26.7.11, and
 * tightened in v26.10.31): a VLESS outbound with no TLS/REALITY/VLESS-Encryption
 * layer is refused unless the server address is a private IP (per Go's IsPrivate,
 * i.e. RFC 1918 + IPv6 ULA), loopback, or link-local. A regular public IP — or a
 * public domain — will fail with:
 *   "vless without TLS or other encryption is prohibited unless the server
 *    address is a private IP or domain"
 * See XTLS/Xray-core#6303 and #7249.
 */

export type VlessHostClass = 'loopback' | 'private-ip' | 'link-local' | 'public-ip' | 'domain';

export interface ParsedVlessShareUri {
  endpointHost: string;
  port: number;
  clientId: string;
  clientEmail: string;
  clientFlow: string;
  /** Value of the URI's `encryption` param; `none` for an ordinary VLESS link. */
  clientEncryption: string;
  remark: string;
  transport: StreamTransport;
  security: StreamSecurity;
  path: string;
  hostHeader: string;
  serviceName: string;
  mode: string;
  /** SNI / REALITY serverName from the URI (falls back to the endpoint host for TLS). */
  sni: string;
  /** REALITY client fingerprint (`fp`). */
  fingerprint: string;
  /** REALITY public key (`pbk`) — client-side only material, safe to display. */
  realityPublicKey: string;
  /** REALITY short ID (`sid`). */
  realityShortId: string;
  /** REALITY spiderX path (`spx`). */
  realitySpiderX: string;
  /** Comma-separated ALPN list from the URI (`alpn`). */
  alpn: string;
  rawStreamSettingsJson: string;
  /** Human-readable descriptions of the copy artefacts that were cleaned up. */
  normalizations: string[];
  /** Non-fatal issues the user should know before using the link. */
  warnings: string[];
}

const supportedTransports = new Set<StreamTransport>([
  'tcp',
  'raw',
  'ws',
  'grpc',
  'httpupgrade',
  'xhttp',
]);

/** Classifies an address the same way Xray-core's plain-VLESS rule does. */
export function classifyVlessHost(host: string): VlessHostClass {
  const cleaned = host.replace(/^\[|\]$/g, '').toLowerCase();
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const parts = cleaned.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 127) return 'loopback';
    if (a === 169 && b === 254) return 'link-local';
    if (a === 10) return 'private-ip';
    if (a === 172 && b >= 16 && b <= 31) return 'private-ip';
    if (a === 192 && b === 168) return 'private-ip';
    return 'public-ip'; // 100.64.0.0/10 (CGNAT) counts as public on current cores.
  }
  if (ipVersion === 6) {
    if (cleaned === '::1') return 'loopback';
    if (cleaned.startsWith('fe80:')) return 'link-local';
    const first = parseInt(cleaned.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return 'private-ip'; // fc00::/7 ULA
    return 'public-ip';
  }
  return 'domain';
}

/** True when current Xray-core refuses a plain (security=none, encryption=none) VLESS outbound to this host. */
export function isPlainVlessBlocked(host: string, security: string, encryption: string): boolean {
  if (security !== 'none') return false;
  if (encryption !== 'none' && encryption !== '') return false; // VLESS Encryption is exempt from the rule.
  const cls = classifyVlessHost(host);
  if (cls === 'loopback' || cls === 'private-ip' || cls === 'link-local') return false;
  // Core also consults a built-in list of private domains; regular public
  // domains are NOT exempt, so treat them as blocked here. Custom private
  // domains (split-horizon DNS) are the documented escape hatch, and
  // security=none is not a sane default for them either way.
  return true;
}

export const PLAIN_VLESS_BLOCKED_MESSAGE =
  'vless without TLS or other encryption is prohibited unless the server address is a private IP or domain — ' +
  'Xray-core (v26.7.11+) refuses to build this outbound. Put TLS or REALITY on the inbound (recommended: VLESS+XHTTP+REALITY) ' +
  'or point the link at a private address. Changing only the client app will not help.';

function normalizePastedUri(input: string): { normalized: string; normalizations: string[] } {
  const normalizations: string[] = [];
  let value = input.trim();
  if (value !== input) normalizations.push('Trimmed surrounding whitespace.');

  const deescaped = value.replace(/\\([\[\]()_])/g, '$1');
  if (deescaped !== value) {
    normalizations.push('Removed shell/Markdown escape characters (\\[, \\], \\(, \\), \\_).');
  }
  value = deescaped;

  const entities = value.replace(/&(?:amp;)+/gi, '&');
  if (entities !== value) normalizations.push('Decoded HTML entities (&amp; → &).');
  value = entities;

  const links = value.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1');
  if (links !== value) normalizations.push('Unwrapped Markdown links into their visible text.');
  value = links;

  return { normalized: value, normalizations };
}

function decodePart(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`The pasted VLESS URI has invalid encoding in its ${label}.`);
  }
}

/**
 * The share-link fragment is `${remark}-${clientEmail}` with no escaping between
 * the two — both can contain hyphens, so the email cannot be recovered reliably.
 * Use a clearly-labelled synthetic address instead of guessing wrong.
 */
function safeEmailFromLabel(_label: string, clientId: string): string {
  return `imported-${clientId.slice(0, 8)}@foxrouter.local`;
}

function safeRemarkFromLabel(label: string): string {
  const prefix = label.split(/-(?:user|client)-/i, 1)[0]?.trim();
  return (prefix || 'Imported-VLESS').slice(0, 80);
}

/** Parses a client-side VLESS share URI into the parameters a client needs to build the outbound. */
export function parseVlessShareUri(input: string): ParsedVlessShareUri {
  const { normalized, normalizations } = normalizePastedUri(input);
  let uri: URL;
  try {
    uri = new URL(normalized);
  } catch {
    throw new Error('Paste a complete VLESS URI, including its vless:// scheme.');
  }

  if (uri.protocol.toLowerCase() !== 'vless:') {
    throw new Error('Only vless:// share URIs can be tested here.');
  }

  const clientId = decodePart(uri.username, 'client ID');
  if (!clientId) throw new Error('The VLESS URI is missing its client ID.');
  if (!uri.hostname || !uri.port) {
    throw new Error('The VLESS URI must include a server host and port.');
  }
  const port = Number(uri.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The VLESS URI has an invalid server port.');
  }

  const params = uri.searchParams;
  const warnings: string[] = [];

  const transportText = (params.get('type') || 'tcp').toLowerCase();
  const transport = (transportText === 'tcp' ? 'tcp' : transportText) as StreamTransport;
  if (!supportedTransports.has(transport)) {
    throw new Error(
      `Transport "${transportText}" is not supported by this tool. Supported types: tcp, raw, ws, grpc, httpupgrade, xhttp.`,
    );
  }

  const securityText = (params.get('security') || 'none').toLowerCase();
  if (securityText !== 'none' && securityText !== 'tls' && securityText !== 'reality') {
    throw new Error(`Security "${securityText}" is not supported by this tool (expected none, tls or reality).`);
  }
  const security = securityText as StreamSecurity;
  const clientEncryption = params.get('encryption') ?? 'none';
  if (clientEncryption !== 'none') {
    warnings.push(
      `encryption=${clientEncryption} uses VLESS Encryption. That is only interoperable with Xray-based clients, not sing-box/Mihomo.`,
    );
  }

  const path = params.get('path') || '/';
  const hostHeader = params.get('host') || '';
  const serviceName = params.get('serviceName') || '';
  const mode = params.get('mode') || 'auto';
  const sni = params.get('sni') || (security === 'tls' ? uri.hostname : '');
  const fingerprint = params.get('fp') || 'chrome';
  const realityPublicKey = params.get('pbk') || '';
  const realityShortId = params.get('sid') || '';
  const realitySpiderX = params.get('spx') || '';
  const alpn = params.get('alpn') || '';
  const label = decodePart(uri.hash.replace(/^#/, ''), 'label');

  if (security === 'reality') {
    if (!realityPublicKey) {
      throw new Error('A REALITY link must include the public key (pbk=…). Without it the client cannot connect.');
    }
    if (!sni) {
      throw new Error('A REALITY link must include sni=… (the camouflaged TLS site). Without it the client cannot connect.');
    }
    if (transport === 'ws' || transport === 'httpupgrade') {
      throw new Error(
        `REALITY does not run over ${transport.toUpperCase()} — it only supports RAW (TCP), XHTTP and gRPC.`,
      );
    }
  }
  if (transport === 'grpc' && !serviceName) {
    throw new Error('The gRPC URI is missing serviceName.');
  }

  let transportSettings: Record<string, unknown> = {};
  switch (transport) {
    case 'xhttp':
      transportSettings = {
        xhttpSettings: { path, ...(hostHeader ? { host: hostHeader } : {}), mode },
      };
      break;
    case 'ws':
      transportSettings = {
        wsSettings: { path, ...(hostHeader ? { headers: { Host: hostHeader } } : {}) },
      };
      break;
    case 'httpupgrade':
      transportSettings = {
        httpupgradeSettings: { path, ...(hostHeader ? { host: hostHeader } : {}) },
      };
      break;
    case 'grpc':
      transportSettings = { grpcSettings: { serviceName } };
      break;
    case 'tcp':
    case 'raw':
      break;
  }

  let securitySettings: Record<string, unknown> = {};
  if (security === 'tls') {
    securitySettings = {
      tlsSettings: {
        serverName: sni || undefined,
        ...(alpn ? { alpn: alpn.split(',').map((item) => item.trim()).filter(Boolean) } : {}),
        ...(params.get('fp') ? { fingerprint } : {}),
      },
    };
  } else if (security === 'reality') {
    securitySettings = {
      realitySettings: {
        serverName: sni,
        fingerprint,
        publicKey: realityPublicKey,
        shortId: realityShortId,
        ...(realitySpiderX ? { spiderX: realitySpiderX } : {}),
      },
    };
  }

  const rawStreamSettingsJson = JSON.stringify({
    network: transport,
    security,
    ...transportSettings,
    ...securitySettings,
  });

  if (isPlainVlessBlocked(uri.hostname, security, clientEncryption)) {
    warnings.push(PLAIN_VLESS_BLOCKED_MESSAGE);
  } else if (security === 'none') {
    warnings.push(
      'Plain VLESS sends traffic without any encryption layer. It is only accepted by current Xray-core for private/loopback addresses.',
    );
  }

  return {
    endpointHost: uri.hostname,
    port,
    clientId,
    clientEmail: safeEmailFromLabel(label, clientId),
    clientFlow: params.get('flow') || '',
    clientEncryption,
    remark: safeRemarkFromLabel(label),
    transport,
    security,
    path,
    hostHeader,
    serviceName,
    mode,
    sni,
    fingerprint,
    realityPublicKey,
    realityShortId,
    realitySpiderX,
    alpn,
    rawStreamSettingsJson,
    normalizations,
    warnings,
  };
}
