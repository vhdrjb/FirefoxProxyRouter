import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

/**
 * 1:1 port of the parts of MHSanaei/3x-ui that define how inbounds and clients
 * are created, so FoxRouter produces byte-compatible engine payloads:
 *
 *   internal/web/service/server.go            parseXrayKeyPairOutput (colon-split)
 *   internal/web/service/port_conflict.go     inboundTransports / composeInboundTag / generateInboundTag
 *   internal/web/service/client_crud.go       validateClientEmail / validateClientSubID
 *   frontend/src/utils/index.ts               RandomUtil.randomLowerAndNum
 *   frontend/src/lib/xray/stream-defaults.ts  fillStreamDefaults (default shells)
 *   internal/web/service/inbound.go           canonicalizeStreamNetworkKey (method → network)
 *   frontend/src/schemas/protocols/security/* the REALITY/TLS client-side payload shape
 *
 * Everything here is synchronous and side-effect free except generateX25519KeyPair*
 * and generateX25519KeyPairViaXray.
 */

/* ------------------------------------------------------------------ */
/* X25519 keypairs                                                     */
/* ------------------------------------------------------------------ */

export interface XrayKeyPair {
  privateKey: string;
  publicKey: string;
}

/**
 * Mirror of 3x-ui's `parseXrayKeyPairOutput`: split the first two "Label: value"
 * lines on ':' and take the value after the first colon, trimmed. Xray-core ≥ 26
 * prints `Password (PublicKey): <key>` for the second line; the colon-split reads
 * that correctly. Extra lines (e.g. `Hash32:`) are ignored, exactly like upstream.
 *
 * A defensive regex fallback covers outputs where the pair is not on the first
 * two lines; older behaviour (matching key labels anywhere) is kept so configs
 * produced by every released xray still parse.
 */
export function parseXrayKeyPairOutput(output: string): XrayKeyPair {
  const lines = output.split('\n');
  if (lines.length >= 2) {
    const first = lines[0]!.split(':');
    const second = lines[1]!.split(':');
    const privateKey = first.length >= 2 ? first[1]!.trim() : '';
    const publicKey = second.length >= 2 ? second[1]!.trim() : '';
    if (privateKey && publicKey) {
      return { privateKey, publicKey };
    }
  }
  const privateMatch = /private\s*key\s*[:=]\s*([A-Za-z0-9_+/=-]{20,})/i.exec(output);
  const publicMatch = /public\s*key[^:=\n]*[:=]\s*([A-Za-z0-9_+/=-]{20,})/i.exec(output);
  if (privateMatch && publicMatch) {
    return { privateKey: privateMatch[1]!, publicKey: publicMatch[1]! };
  }
  throw new Error(
    `Could not parse the Xray keypair output: ${output.trim().slice(0, 200) || '(empty)'}`,
  );
}

/**
 * Generate an X25519 keypair exactly like `xray x25519` does, but through
 * node:crypto — the private key is the last 32 bytes of the PKCS#8 export and the
 * public key the last 32 bytes of the SPKI export, both encoded as unpadded
 * base64url, byte-for-byte the same wire format the panel stores. Works even
 * when no xray binary is installed.
 */
export function generateX25519KeyPair(): XrayKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const pubDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey: privDer.subarray(privDer.length - 32).toString('base64url'),
    publicKey: pubDer.subarray(pubDer.length - 32).toString('base64url'),
  };
}

/** 3x-ui's ServerService.GetNewX25519Cert — spawn `xray x25519` and parse it. */
export function generateX25519KeyPairViaXray(xrayBinary: string): Promise<XrayKeyPair> {
  return new Promise((resolve, reject) => {
    execFile(
      xrayBinary,
      ['x25519'],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `xray x25519 failed: ${error.message}${
                stderr ? ` — ${String(stderr).trim().slice(0, 300)}` : ''
              }`,
            ),
          );
          return;
        }
        try {
          resolve(parseXrayKeyPairOutput(String(stdout)));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/* ------------------------------------------------------------------ */
/* Random identifiers (3x-ui RandomUtil)                               */
/* ------------------------------------------------------------------ */

/** 3x-ui `RandomUtil.randomLowerAndNum(length)` — crypto-strong lowercase alphanumerics. */
export function randomLowerAndNum(length = 16): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let index = 0; index < length; index += 1) {
    out += alphabet[bytes[index]! % alphabet.length];
  }
  return out;
}

/** 3x-ui `RandomUtil.randomUUID()`. */
export function randomUUIDv4(): string {
  return randomUUID();
}

/** Hex REALITY shortId of the given byte length (panel default: 4 bytes / 8 hex chars). */
export function randomHexShortId(byteLength = 4): string {
  return randomBytes(byteLength).toString('hex');
}

/* ------------------------------------------------------------------ */
/* Client validation (internal/web/service/client_crud.go)             */
/* ------------------------------------------------------------------ */

/** Forbidden in client emails and subIds: '/', '\\', control chars and any whitespace. */
export function hasForbiddenClientChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '/' || char === '\\' || code < 0x20 || code === 0x7f || /\s/u.test(char)) {
      return true;
    }
  }
  return false;
}

export function validateClientEmail(email: string): string | null {
  if (email === '.' || email === '..') return "client email must not be '.' or '..'";
  if (hasForbiddenClientChar(email)) return `client email contains an invalid character: ${email}`;
  return null;
}

export function validateClientSubId(subId: string): string | null {
  if (hasForbiddenClientChar(subId)) return `client subId contains an invalid character: ${subId}`;
  return null;
}

/** Maps client input validation failures to HTTP status codes for the panel API. */
export function clientInputErrorStatus(message: string): 409 | 400 | null {
  if (/^duplicate email/i.test(message) || /subid already in use/i.test(message)) return 409;
  if (/invalid character|must not be/i.test(message)) return 400;
  return null;
}

/* ------------------------------------------------------------------ */
/* Inbound tags (internal/web/service/port_conflict.go)                */
/* ------------------------------------------------------------------ */

export const TRANSPORT_TCP = 1;
export const TRANSPORT_UDP = 2;

function parseJsonLoose(value: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object') return value as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Port of `inboundTransports`: protocols that ignore streamSettings return fixed
 * bits; otherwise the stream network picks tcp vs udp, and SS/Tunnel optionally
 * override via a settings CSV field; never returns 0.
 */
export function inboundTransportBits(
  protocol: string,
  streamSettings: string | Record<string, unknown> | null | undefined,
  settings: string | Record<string, unknown> | null | undefined,
): number {
  switch (protocol.toLowerCase()) {
    case 'hysteria':
    case 'wireguard':
    case 'amneziawg':
    case 'tuic':
      return TRANSPORT_UDP;
    case 'mtproto':
      return TRANSPORT_TCP;
  }

  let bits = 0;
  const network = String(parseJsonLoose(streamSettings).network ?? '');
  switch (network) {
    case 'kcp':
    case 'quic':
      bits |= TRANSPORT_UDP;
      break;
    default:
      bits |= TRANSPORT_TCP;
      break;
  }

  switch (protocol.toLowerCase()) {
    case 'shadowsocks':
    case 'tunnel': {
      const key = protocol.toLowerCase() === 'tunnel' ? 'allowedNetwork' : 'network';
      const raw = parseJsonLoose(settings)[key];
      if (typeof raw === 'string' && raw !== '') {
        bits = 0;
        for (const part of raw.split(',')) {
          const trimmed = part.trim();
          if (trimmed === 'tcp') bits |= TRANSPORT_TCP;
          if (trimmed === 'udp') bits |= TRANSPORT_UDP;
        }
      }
      break;
    }
    case 'mixed': {
      if (parseJsonLoose(settings).udp === true) bits |= TRANSPORT_UDP;
      break;
    }
  }

  return bits === 0 ? TRANSPORT_TCP : bits;
}

export function transportTagSuffix(bits: number): string {
  if (bits === TRANSPORT_TCP) return 'tcp';
  if (bits === TRANSPORT_UDP) return 'udp';
  if (bits === (TRANSPORT_TCP | TRANSPORT_UDP)) return 'tcpudp';
  return 'any';
}

export function nodeTagPrefix(nodeId?: number | null): string {
  return nodeId == null ? '' : `n${nodeId}-`;
}

export function baseInboundTag(port: number): string {
  return `in-${port}`;
}

export function composeInboundTag(port: number, bits: number, nodeId?: number | null): string {
  return `${nodeTagPrefix(nodeId)}${baseInboundTag(port)}-${transportTagSuffix(bits)}`;
}

/**
 * Port of `generateInboundTag`: candidate `in-<port>-<bits>`, then `-2`…`-99`
 * until `exists` reports the tag free. `exists` receives the candidate tag.
 */
export function generateUniqueInboundTag(
  port: number,
  bits: number,
  exists: (tag: string) => boolean,
  nodeId?: number | null,
): string {
  const candidate = composeInboundTag(port, bits, nodeId);
  if (!exists(candidate)) return candidate;
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const next = `${candidate}-${suffix}`;
    if (!exists(next)) return next;
  }
  throw new Error(`could not pick a unique inbound tag for port: ${port}`);
}

/* ------------------------------------------------------------------ */
/* Stream settings assembly (frontend/src/lib/xray/stream-defaults.ts)  */
/* ------------------------------------------------------------------ */

/** Default sub-settings shell for each network, mirroring 3x-ui's zod defaults. */
const NETWORK_DEFAULT_SHELLS: Record<string, { key: string; shell: Record<string, unknown> }> = {
  tcp: { key: 'tcpSettings', shell: {} },
  kcp: { key: 'kcpSettings', shell: {} },
  ws: { key: 'wsSettings', shell: { path: '/' } },
  grpc: { key: 'grpcSettings', shell: { serviceName: '' } },
  httpupgrade: { key: 'httpupgradeSettings', shell: { path: '/' } },
  xhttp: { key: 'xhttpSettings', shell: { path: '/', mode: 'auto' } },
  hysteria: { key: 'hysteriaSettings', shell: {} },
};

/** 3x-ui TlsStreamSettingsSchema.parse({}) — the panel's TLS default block. */
export function defaultTlsSettings(): Record<string, unknown> {
  return {
    serverName: '',
    minVersion: '1.2',
    maxVersion: '1.3',
    cipherSuites: '',
    rejectUnknownSni: false,
    disableSystemRoot: false,
    enableSessionResumption: false,
    certificates: [],
    alpn: ['h2', 'http/1.1'],
    echServerKeys: '',
    settings: {
      fingerprint: '',
      echConfigList: '',
      pinnedPeerCertSha256: [],
      verifyPeerCertByName: '',
    },
  };
}

export interface RealitySettingsInput {
  sni?: string;
  target?: string;
  shortIds?: string[];
  privateKey?: string;
  publicKey?: string;
  fingerprint?: string;
  spiderX?: string;
  xver?: number;
}

/**
 * 3x-ui RealityStreamSettingsSchema.parse({}) with the caller's values filled
 * in. Writes both `target` (3x-ui canonical) and `dest` (accepted alias) so the
 * same payload round-trips through both panel shapes.
 */
export function buildRealitySettings(input: RealitySettingsInput = {}): Record<string, unknown> {
  const sni = (input.sni ?? '').trim();
  const target =
    input.target?.trim() ||
    (sni ? `${sni}:443` : '');
  return {
    show: false,
    xver: input.xver ?? 0,
    target,
    dest: target,
    serverNames: sni ? [sni] : [],
    privateKey: input.privateKey ?? '',
    minClientVer: '',
    maxClientVer: '',
    maxTimediff: 0,
    shortIds: input.shortIds ?? [],
    mldsa65Seed: '',
    settings: {
      publicKey: input.publicKey ?? '',
      fingerprint: input.fingerprint ?? 'chrome',
      serverName: '',
      spiderX: input.spiderX ?? '/',
      mldsa65Verify: '',
    },
  };
}

/**
 * `fillStreamDefaults` on the wire: ensure a `network`/`security` pair and the
 * matching sub-settings shells exist. Existing keys are preserved untouched —
 * imported 3x-ui rows round-trip byte-identically.
 */
export function fillStreamDefaults(
  stream: Record<string, unknown>,
): Record<string, unknown> {
  const network = typeof stream.network === 'string' && stream.network !== '' ? stream.network : 'tcp';
  const security = typeof stream.security === 'string' && stream.security !== '' ? stream.security : 'none';
  const out: Record<string, unknown> = { ...stream, network, security };
  const networkDefault = NETWORK_DEFAULT_SHELLS[network];
  if (networkDefault && out[networkDefault.key] === undefined) {
    out[networkDefault.key] = { ...networkDefault.shell };
  }
  if (security === 'tls' && out.tlsSettings === undefined) {
    out.tlsSettings = defaultTlsSettings();
  }
  if (security === 'reality' && out.realitySettings === undefined) {
    out.realitySettings = buildRealitySettings({});
  }
  return out;
}

/**
 * 3x-ui `canonicalizeStreamNetworkKey`: a streamSettings JSON naming its
 * transport under "method" is rewritten to "network" ("method" wins when both
 * are present, matching xray-core's own precedence).
 */
export function normalizeStreamNetworkKey(
  streamSettingsJson: string,
): string {
  const stream = parseJsonLoose(streamSettingsJson);
  const method = stream.method;
  if (typeof method !== 'string' || method === '') return streamSettingsJson;
  stream.network = method;
  delete stream.method;
  return JSON.stringify(stream, null, 2);
}

/**
 * 3x-ui `normalizeSniffing`: a falsy/absent `enabled` canonicalizes to the bare
 * `{ enabled: false }`; an enabled sniffing payload rides through verbatim.
 */
export function normalizeSniffing(
  sniffing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!sniffing || sniffing.enabled !== true) return { enabled: false };
  return { ...sniffing };
}
