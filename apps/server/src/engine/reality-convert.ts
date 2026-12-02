import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { StreamTransport, V2RayInbound } from '@foxrouter/shared';

/**
 * Converts a plain-VLESS (`security=none`) inbound into a VLESS+REALITY inbound.
 *
 * Plain VLESS over a public IP is rejected by current Xray-core clients, so these
 * links are unusable. REALITY needs an X25519 keypair: the private key goes into
 * the server-side inbound config (and stays there), the public key is embedded in
 * the client share link as `pbk=`.
 */

export interface RealityKeypair {
  privateKey: string;
  publicKey: string;
}

/** Parses the output of `xray x25519` (both `Private key:` and legacy `PrivateKey:` formats). */
export function parseRealityKeygenOutput(stdout: string): RealityKeypair {
  const privateMatch = /private\s*(?:key)?\s*[:=]?\s*([A-Za-z0-9_+/-]{32,}={0,2})/i.exec(stdout);
  const publicMatch = /public\s*(?:key)?\s*[:=]?\s*([A-Za-z0-9_+/-]{32,}={0,2})/i.exec(stdout);
  if (!privateMatch || !publicMatch) {
    throw new Error(`Could not parse the Xray keypair output: ${stdout.trim().slice(0, 200) || '(empty)'}`);
  }
  return { privateKey: privateMatch[1]!, publicKey: publicMatch[1]! };
}

export function generateRealityKeypair(xrayBinary: string): Promise<RealityKeypair> {
  return new Promise((resolve, reject) => {
    execFile(
      xrayBinary,
      ['x25519'],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`Xray keypair generation failed: ${error.message}${stderr ? ` — ${String(stderr).trim().slice(0, 300)}` : ''}`));
          return;
        }
        try {
          resolve(parseRealityKeygenOutput(String(stdout)));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

export function generateShortId(): string {
  return randomBytes(4).toString('hex'); // 8 hex chars, like the panel's other REALITY shortIds
}

export interface RealityConversionInput {
  inbound: V2RayInbound;
  sni: string;
  keypair: RealityKeypair;
  shortId: string;
}

export interface RealityConversionOutput {
  /** Patch to apply via the engine bridge's updateInbound. */
  patch: {
    security: 'reality';
    transport: StreamTransport;
    sni: string;
    path: string;
    realityPublicKey: string;
    realityShortId: string;
    realityDest: string;
    rawStreamSettingsJson: string;
  };
  transportFrom: StreamTransport;
  transportTo: StreamTransport;
  /** True when the transport had to change because REALITY cannot run over it (ws/httpupgrade → xhttp). */
  transportChanged: boolean;
}

const REALITY_TRANSPORTS = new Set<StreamTransport>(['tcp', 'raw', 'xhttp', 'grpc']);
const XHTTP_FALLBACK: StreamTransport = 'xhttp';

export function isRealityConvertible(inbound: V2RayInbound): { convertible: boolean; reason?: string } {
  if (inbound.protocol !== 'vless') {
    return { convertible: false, reason: `Only VLESS inbounds can be converted to REALITY (this one is ${inbound.protocol}).` };
  }
  if (inbound.security !== 'none') {
    return { convertible: false, reason: `This inbound already has security=${inbound.security}; there is nothing to convert.` };
  }
  const transport = inbound.transport;
  if (REALITY_TRANSPORTS.has(transport)) return { convertible: true };
  if (transport === 'ws' || transport === 'httpupgrade') return { convertible: true };
  return { convertible: false, reason: `REALITY cannot run over ${transport.toUpperCase()}; convert the transport to XHTTP, RAW/TCP or gRPC first.` };
}

const SNI_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function assertValidSni(sni: string): void {
  if (!SNI_PATTERN.test(sni)) {
    throw new Error(`“${sni}” is not a valid TLS server name. Use a domain such as www.microsoft.com.`);
  }
}

/** Builds the update patch that switches an inbound to VLESS+REALITY. */
export function buildRealityConversion(input: RealityConversionInput): RealityConversionOutput {
  const { inbound, sni, keypair, shortId } = input;
  assertValidSni(sni);
  const path = inbound.path || '/';
  const transportFrom = inbound.transport;
  const transportTo = REALITY_TRANSPORTS.has(transportFrom) ? transportFrom : XHTTP_FALLBACK;

  let priorHost: string | undefined;
  try {
    const prior = JSON.parse(inbound.rawStreamSettingsJson) as Record<string, unknown>;
    const wsHeaders = (prior?.wsSettings as Record<string, unknown> | undefined)?.headers as Record<string, unknown> | undefined;
    const wsHost = wsHeaders?.Host;
    const httpUpgradeHost = (prior?.httpupgradeSettings as Record<string, unknown> | undefined)?.host;
    const xhttpHost = (prior?.xhttpSettings as Record<string, unknown> | undefined)?.host;
    priorHost = [wsHost, httpUpgradeHost, xhttpHost].find((host) => typeof host === 'string' && host) as string | undefined;
  } catch {
    priorHost = undefined;
  }

  let transportSettings: Record<string, unknown> = {};
  if (transportTo === 'xhttp') {
    transportSettings = {
      xhttpSettings: { path, ...(priorHost ? { host: priorHost } : {}), mode: 'auto' },
    };
  } else if (transportTo === 'grpc') {
    transportSettings = { grpcSettings: { serviceName: inbound.serviceName || 'grpc' } };
  }

  const dest = `${sni}:443`;
  const rawStreamSettingsJson = JSON.stringify(
    {
      network: transportTo,
      security: 'reality',
      ...transportSettings,
      realitySettings: {
        dest,
        serverNames: [sni],
        privateKey: keypair.privateKey,
        shortIds: [shortId],
        settings: { publicKey: keypair.publicKey, fingerprint: 'firefox' },
      },
    },
    null,
    2,
  );

  return {
    patch: {
      security: 'reality',
      transport: transportTo,
      sni,
      path,
      realityPublicKey: keypair.publicKey,
      realityShortId: shortId,
      realityDest: dest,
      rawStreamSettingsJson,
    },
    transportFrom,
    transportTo,
    transportChanged: transportFrom !== transportTo,
  };
}
