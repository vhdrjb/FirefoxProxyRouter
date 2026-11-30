import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import {
  ConnectionProbeMode,
  ConnectionProbeRequest,
  ConnectionProbeResult,
  ConnectionProbeStep,
  FirefoxAccount,
  NonWebPortPolicy,
  ProxyPool,
} from '@foxrouter/shared';
import { poolOutboundTag } from './xray-routing-compiler.js';

const MOZILLA_TCP_PORTS = new Set([80, 443, 8080, 8443]);

export interface ParsedProbeTarget {
  scheme: 'http' | 'https' | 'tcp';
  host: string;
  port: number;
  path: string;
  normalizedTarget: string;
}

/**
 * Parses user-supplied connection test inputs cleanly:
 * - Full URLs: `https://api.ipify.org?format=json`, `http://example.com:8080/health`
 * - TCP URIs: `tcp://smtp.gmail.com:587`
 * - Host + Port: `1.1.1.1:443`, `[2606:4700:4700::1111]:443`, `github.com:22`
 * - Bare Host / Domain / IP: `cloudflare.com`, `ifconfig.me/ip`
 */
export function parseProbeTarget(
  rawInput: string,
  mode: ConnectionProbeMode = 'auto',
): ParsedProbeTarget {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Target address is required');
  }

  // Case 1: Explicit scheme (`http://`, `https://`, `tcp://`, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (proto !== 'http' && proto !== 'https' && proto !== 'tcp') {
      throw new Error(`Unsupported protocol "${proto}://" — use https://, http://, or tcp://`);
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host) {
      throw new Error('Invalid hostname in target address');
    }

    const defaultPort = proto === 'http' ? 80 : 443;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port "${parsed.port}" (must be 1–65535)`);
    }

    const effectiveScheme: 'http' | 'https' | 'tcp' =
      mode === 'tcp' ? 'tcp' : (proto as 'http' | 'https' | 'tcp');
    const path =
      effectiveScheme === 'tcp'
        ? '/'
        : `${parsed.pathname || '/'}${parsed.search || ''}`;
    const bracketHost = host.includes(':') ? `[${host}]` : host;
    const normalizedTarget =
      effectiveScheme === 'tcp'
        ? `tcp://${bracketHost}:${port}`
        : `${effectiveScheme}://${bracketHost}${
            (effectiveScheme === 'https' && port === 443) ||
            (effectiveScheme === 'http' && port === 80)
              ? ''
              : `:${port}`
          }${path}`;

    return {
      scheme: effectiveScheme,
      host,
      port,
      path,
      normalizedTarget,
    };
  }

  // Case 2: Bare IPv6 with optional port `[2606:4700::1111]:443` or `2606:4700::1111`
  const bracketMatch = trimmed.match(/^\[([^\]]+)\](?::(\d+))?(\/.*)?$/);
  if (bracketMatch) {
    const host = bracketMatch[1]!;
    const explicitPort = bracketMatch[2] ? Number(bracketMatch[2]) : undefined;
    const pathPart = bracketMatch[3] || '/';
    return finalizeHostPortTarget(host, explicitPort, pathPart, mode);
  }

  if (net.isIP(trimmed) === 6) {
    return finalizeHostPortTarget(trimmed, undefined, '/', mode);
  }

  // Case 3: `host:port/path`, `host:port`, `host/path`, or `host`
  const slashIdx = trimmed.indexOf('/');
  const authority = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const pathPart = slashIdx >= 0 ? trimmed.slice(slashIdx) : '/';

  let host = authority;
  let explicitPort: number | undefined;
  const colonIdx = authority.lastIndexOf(':');
  if (colonIdx > 0 && authority.indexOf(':') === colonIdx) {
    const candidatePort = authority.slice(colonIdx + 1);
    if (!/^\d+$/.test(candidatePort)) {
      throw new Error(`Invalid port "${candidatePort}"`);
    }
    host = authority.slice(0, colonIdx);
    explicitPort = Number(candidatePort);
  }

  if (!host || /\s/.test(host)) {
    throw new Error('Invalid target host or URL');
  }

  return finalizeHostPortTarget(host, explicitPort, pathPart, mode);
}

function finalizeHostPortTarget(
  host: string,
  explicitPort: number | undefined,
  pathPart: string,
  mode: ConnectionProbeMode,
): ParsedProbeTarget {
  const port = explicitPort ?? 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port ${port} is out of range (1–65535)`);
  }

  let scheme: 'http' | 'https' | 'tcp';
  if (mode === 'tcp') {
    scheme = 'tcp';
  } else if (mode === 'http') {
    scheme = port === 80 || port === 8080 ? 'http' : 'https';
  } else {
    // Auto mode: web ports default to HTTP(S), non-web ports default to raw TCP probe
    if (port === 80 || port === 8080) {
      scheme = 'http';
    } else if (port === 443 || port === 8443) {
      scheme = 'https';
    } else {
      scheme = 'tcp';
    }
  }

  const bracketHost = host.includes(':') ? `[${host}]` : host;
  const cleanPath = scheme === 'tcp' ? '/' : pathPart || '/';
  const normalizedTarget =
    scheme === 'tcp'
      ? `tcp://${bracketHost}:${port}`
      : `${scheme}://${bracketHost}${
          (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80)
            ? ''
            : `:${port}`
        }${cleanPath}`;

  return {
    scheme,
    host,
    port,
    path: cleanPath,
    normalizedTarget,
  };
}

/**
 * Checks whether an IP or hostname targets loopback, RFC1918 private networks,
 * link-local metadata (`169.254.169.254`), or IPv6 unique-local/loopback ranges.
 */
export function isPrivateOrLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  const ipVer = net.isIP(lower);
  if (ipVer === 4) {
    const octets = lower.split('.').map((p) => Number(p));
    const [a = 0, b = 0] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (ipVer === 6) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return true; // fe80::/10
    }
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) return isPrivateOrLoopbackHost(mapped);
    }
    return false;
  }

  return false;
}

export interface ExecuteConnectionProbeContext {
  request: ConnectionProbeRequest;
  pool: ProxyPool;
  socksPassword: string;
  activeAccount: FirefoxAccount | null;
  nonWebPolicy: NonWebPortPolicy;
  simulationMode: boolean;
}

/**
 * Dial an authenticated RFC 1929 SOCKS5 tunnel (`127.0.0.1:1081N`) to `targetHost:targetPort`
 * using domain-ATYP (`0x03`) so DNS resolution occurs remotely on the Mozilla/proxy exit.
 */
async function dialViaSocks5(params: {
  proxyHost: string;
  proxyPort: number;
  username?: string;
  password?: string;
  targetHost: string;
  targetPort: number;
  timeoutMs: number;
}): Promise<{ socket: net.Socket; handshakeMs: number }> {
  const started = performance.now();
  const socket = net.connect({
    host: params.proxyHost,
    port: params.proxyPort,
  });

  socket.setTimeout(params.timeoutMs);

  const readExact = (byteCount: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      let chunks = Buffer.alloc(0);

      const cleanup = () => {
        socket.off('readable', onReadable);
        socket.off('error', onErr);
        socket.off('close', onClose);
        socket.off('timeout', onTimeout);
      };

      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('SOCKS5 socket closed prematurely during handshake'));
      };
      const onTimeout = () => {
        cleanup();
        socket.destroy();
        reject(new Error(`Connection timed out after ${params.timeoutMs}ms`));
      };
      const onReadable = () => {
        const needed = byteCount - chunks.length;
        const chunk = socket.read(needed) as Buffer | null;
        if (chunk) {
          chunks = Buffer.concat([chunks, chunk]);
          if (chunks.length >= byteCount) {
            cleanup();
            resolve(chunks);
          }
        }
      };

      socket.on('error', onErr);
      socket.on('close', onClose);
      socket.on('timeout', onTimeout);
      socket.on('readable', onReadable);
      onReadable();
    });

  await new Promise<void>((resolve, reject) => {
    const onConnect = () => {
      socket.off('error', onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      socket.off('connect', onConnect);
      reject(err);
    };
    socket.once('connect', onConnect);
    socket.once('error', onErr);
  });

  try {
    const hasAuth = Boolean(params.username && params.password);
    // 1. Method negotiation: VER=5, NMETHODS, [NO_AUTH(0x00), USERPASS(0x02)]
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const methodReply = await readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Unexpected SOCKS version ${methodReply[0]}`);
    }
    const chosenMethod = methodReply[1];
    if (chosenMethod === 0xff) {
      throw new Error('SOCKS5 listener rejected authentication methods');
    }

    // 2. RFC 1929 Username/Password sub-negotiation
    if (chosenMethod === 0x02) {
      const uBuf = Buffer.from(params.username ?? '', 'utf8');
      const pBuf = Buffer.from(params.password ?? '', 'utf8');
      const authReq = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      socket.write(authReq);
      const authReply = await readExact(2);
      if (authReply[1] !== 0x00) {
        throw new Error('SOCKS5 RFC 1929 authentication failed');
      }
    }

    // 3. CONNECT request
    const ipVer = net.isIP(params.targetHost);
    let addrPart: Buffer;
    if (ipVer === 4) {
      addrPart = Buffer.from([
        0x01,
        ...params.targetHost.split('.').map((n) => Number(n)),
      ]);
    } else {
      const hostBytes = Buffer.from(params.targetHost, 'utf8');
      if (hostBytes.length > 255) {
        throw new Error('Hostname exceeds 255 bytes for SOCKS5 ATYP=DOMAIN');
      }
      addrPart = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(params.targetPort, 0);

    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
    const head = await readExact(4);
    const rep = head[1];
    if (rep !== 0x00) {
      const repReasons: Record<number, string> = {
        0x01: 'General SOCKS server failure',
        0x02: 'Connection not allowed by ruleset (port/policy refused)',
        0x03: 'Network unreachable',
        0x04: 'Host unreachable',
        0x05: 'Connection refused by destination',
        0x06: 'TTL expired',
      };
      throw new Error(repReasons[rep ?? 1] ?? `SOCKS5 CONNECT failed (code 0x${(rep ?? 1).toString(16)})`);
    }

    const atyp = head[3];
    if (atyp === 0x01) {
      await readExact(4 + 2);
    } else if (atyp === 0x04) {
      await readExact(16 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await readExact(1);
      await readExact((lenBuf[0] ?? 0) + 2);
    }

    return {
      socket,
      handshakeMs: Math.max(1, Math.round(performance.now() - started)),
    };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

/**
 * Executes an optional HTTP/1.1 HEAD/GET probe over an established TCP/SOCKS5 socket
 * (upgrading to TLS when `scheme === 'https'`).
 */
async function probeHttpOverSocket(params: {
  socket: net.Socket;
  scheme: 'http' | 'https';
  host: string;
  port: number;
  path: string;
  timeoutMs: number;
}): Promise<{
  tlsMs: number | null;
  tlsVersion: string | null;
  httpMs: number;
  statusCode: number;
  statusText: string;
  contentType: string | null;
  snippet: string | null;
}> {
  let stream: net.Socket | tls.TLSSocket = params.socket;
  let tlsMs: number | null = null;
  let tlsVersion: string | null = null;

  if (params.scheme === 'https') {
    const tlsStart = performance.now();
    const tlsSocket = tls.connect({
      socket: params.socket,
      servername: net.isIP(params.host) ? undefined : params.host,
      ALPNProtocols: ['http/1.1'],
    });
    tlsSocket.setTimeout(params.timeoutMs);

    await new Promise<void>((resolve, reject) => {
      const onSecure = () => {
        tlsSocket.off('error', onErr);
        tlsSocket.off('timeout', onTimeout);
        resolve();
      };
      const onErr = (err: Error) => {
        tlsSocket.off('secureConnect', onSecure);
        tlsSocket.off('timeout', onTimeout);
        reject(err);
      };
      const onTimeout = () => {
        tlsSocket.destroy();
        reject(new Error(`TLS handshake timed out after ${params.timeoutMs}ms`));
      };
      tlsSocket.once('secureConnect', onSecure);
      tlsSocket.once('error', onErr);
      tlsSocket.once('timeout', onTimeout);
    });

    tlsMs = Math.max(1, Math.round(performance.now() - tlsStart));
    tlsVersion = tlsSocket.getProtocol() ?? 'TLSv1.3';
    stream = tlsSocket;
  }

  const httpStart = performance.now();
  const hostHeader =
    (params.scheme === 'https' && params.port === 443) ||
    (params.scheme === 'http' && params.port === 80)
      ? params.host
      : `${params.host}:${params.port}`;

  const rawReq = [
    `GET ${params.path || '/'} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'User-Agent: Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0',
    'Accept: application/json, text/plain, */*',
    'Connection: close',
    '',
    '',
  ].join('\r\n');

  stream.write(rawReq);

  const rawResp = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const maxBytes = 8192;

    const finish = () => {
      stream.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    stream.on('data', (buf: Buffer) => {
      chunks.push(buf);
      total += buf.length;
      if (total >= maxBytes) {
        finish();
      }
    });
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', (err) => {
      if (chunks.length > 0) {
        finish();
      } else {
        reject(err);
      }
    });
  });

  const httpMs = Math.max(1, Math.round(performance.now() - httpStart));
  const sepIdx = rawResp.indexOf('\r\n\r\n');
  const headerPart = sepIdx >= 0 ? rawResp.slice(0, sepIdx) : rawResp;
  const bodyPart = sepIdx >= 0 ? rawResp.slice(sepIdx + 4) : '';

  const lines = headerPart.split('\r\n');
  const statusLine = lines[0] ?? 'HTTP/1.1 200 OK';
  const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})(?:\s+(.*))?$/i);
  const statusCode = statusMatch ? Number(statusMatch[1]) : 200;
  const statusText = (statusMatch?.[2] ?? 'OK').trim();

  let contentType: string | null = null;
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':');
    if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === 'content-type') {
      contentType = line.slice(idx + 1).trim();
      break;
    }
  }

  const cleanSnippet = bodyPart
    .replace(/[^\x20-\x7E\n\r\t]/g, '')
    .trim()
    .slice(0, 280);

  return {
    tlsMs,
    tlsVersion,
    httpMs,
    statusCode,
    statusText,
    contentType,
    snippet: cleanSnippet || null,
  };
}

export async function executeConnectionProbe(
  ctx: ExecuteConnectionProbeContext,
): Promise<ConnectionProbeResult> {
  const overallStart = performance.now();
  const checkedAt = new Date().toISOString();
  const { request, pool, socksPassword, activeAccount, nonWebPolicy, simulationMode } = ctx;

  const parsed = parseProbeTarget(request.target, request.mode);
  const poolListenAddr = `${pool.listenHost}:${pool.listenPort}`;
  const mozillaPortAllowed = MOZILLA_TCP_PORTS.has(parsed.port);
  const steps: ConnectionProbeStep[] = [];

  // Step 1: SSRF / Private / Loopback Bogon Inspection (matches Xray rule #1)
  let ssrfBlocked = isPrivateOrLoopbackHost(parsed.host);
  if (!ssrfBlocked && !simulationMode && net.isIP(parsed.host) === 0) {
    try {
      const resolved = await lookup(parsed.host, { all: true });
      if (resolved.some((r) => isPrivateOrLoopbackHost(r.address))) {
        ssrfBlocked = true;
      }
    } catch {
      // Remote SOCKS5 ATYP=DOMAIN resolution will handle public domains even if local DNS is restricted
    }
  }

  if (ssrfBlocked) {
    steps.push({
      step: 'SSRF & Loopback Bogon Guard',
      status: 'blocked',
      latencyMs: 1,
      detail: `Blocked private/loopback target "${parsed.host}" via outbound "block-blackhole" (protects Ubuntu host 127.0.0.1 services)`,
    });

    return {
      ok: false,
      checkedAt,
      inputTarget: request.target,
      normalizedTarget: parsed.normalizedTarget,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      poolId: pool.id,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision: 'blocked_ssrf',
      outboundTag: 'block-blackhole',
      activeAccountEmail: activeAccount?.email ?? null,
      exitIp: activeAccount?.exitIp ?? null,
      exitCountry: activeAccount?.exitCountry ?? null,
      exitCity: activeAccount?.exitCity ?? null,
      statusCode: null,
      statusText: null,
      tlsVersion: null,
      contentType: null,
      responseSnippet: null,
      totalLatencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
      error: `Target "${parsed.host}" resolves to a private, loopback, or bogon address and is strictly blocked.`,
      steps,
    };
  }

  steps.push({
    step: 'SSRF & Bogon Guard',
    status: 'ok',
    latencyMs: 1,
    detail: `Public destination verified (${parsed.host}:${parsed.port})`,
  });

  // Step 2: Mozilla Fastly Port & Non-Web Fallback Evaluation
  let routingDecision: ConnectionProbeResult['routingDecision'] = 'firefox_chain';
  let outboundTag = poolOutboundTag(pool.id);

  if (!mozillaPortAllowed) {
    if (nonWebPolicy.mode === 'strict_block') {
      routingDecision = 'blocked_non_web_port';
      outboundTag = 'block-blackhole';
      steps.push({
        step: 'Xray Port Routing Policy',
        status: 'blocked',
        latencyMs: 1,
        detail: `Port ${parsed.port} is outside Mozilla Fastly web ports (80, 443, 8080, 8443) and Non-Web Policy is "Strict Block"`,
      });

      return {
        ok: false,
        checkedAt,
        inputTarget: request.target,
        normalizedTarget: parsed.normalizedTarget,
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        path: parsed.path,
        poolId: pool.id,
        poolListenAddr,
        mozillaPortAllowed: false,
        routingDecision,
        outboundTag,
        activeAccountEmail: activeAccount?.email ?? null,
        exitIp: activeAccount?.exitIp ?? null,
        exitCountry: activeAccount?.exitCountry ?? null,
        exitCity: activeAccount?.exitCity ?? null,
        statusCode: null,
        statusText: null,
        tlsVersion: null,
        contentType: null,
        responseSnippet: null,
        totalLatencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
        error: `Port ${parsed.port} is refused by Mozilla Fastly relays and blocked by current "Strict Block" policy. Switch Non-Web Port Fallback to Direct VPS or WARP/SOCKS5 if needed.`,
        steps,
      };
    }

    if (nonWebPolicy.mode === 'direct_vps') {
      routingDecision = 'fallback_direct_vps';
      outboundTag = 'direct-vps';
    } else if (nonWebPolicy.mode === 'warp_fallback') {
      routingDecision = 'fallback_warp';
      outboundTag = 'warp-outbound';
    } else {
      routingDecision = 'fallback_custom_socks';
      outboundTag = 'custom-socks-fallback';
    }

    steps.push({
      step: 'Xray Port Routing Policy',
      status: 'warn',
      latencyMs: 1,
      detail: `Port ${parsed.port} is non-web -> Rerouted via fallback outbound "${outboundTag}" (${nonWebPolicy.mode})`,
    });
  } else {
    steps.push({
      step: 'Xray Port Routing Policy',
      status: 'ok',
      latencyMs: 1,
      detail: `Port ${parsed.port} allowed by Mozilla Fastly -> Routed to "${outboundTag}" (${poolListenAddr})`,
    });
  }

  // Step 3: Simulation Mode Deterministic Probe (for preview / sandbox / unit tests)
  if (simulationMode) {
    return buildSimulatedProbeResult({
      request,
      parsed,
      pool,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision,
      outboundTag,
      activeAccount,
      checkedAt,
      steps,
    });
  }

  // Step 4: Live Production Probe through SOCKS5 Pool (or configured fallback)
  try {
    let socket: net.Socket;
    if (routingDecision === 'firefox_chain') {
      const dialed = await dialViaSocks5({
        proxyHost: pool.listenHost,
        proxyPort: pool.listenPort,
        username: pool.socksUsername,
        password: socksPassword,
        targetHost: parsed.host,
        targetPort: parsed.port,
        timeoutMs: request.timeoutMs,
      });
      socket = dialed.socket;
      steps.push({
        step: 'Firefox Core SOCKS5 + Fastly Tunnel',
        status: 'ok',
        latencyMs: dialed.handshakeMs,
        detail: `Connected via ${poolListenAddr} (${pool.transport.toUpperCase()}) -> ${parsed.host}:${parsed.port}`,
      });
    } else if (
      routingDecision === 'fallback_warp' ||
      routingDecision === 'fallback_custom_socks'
    ) {
      const dialed = await dialViaSocks5({
        proxyHost: nonWebPolicy.customSocksHost || '127.0.0.1',
        proxyPort: nonWebPolicy.customSocksPort || 40000,
        username: nonWebPolicy.customSocksUsername || undefined,
        password: nonWebPolicy.customSocksPassword || undefined,
        targetHost: parsed.host,
        targetPort: parsed.port,
        timeoutMs: request.timeoutMs,
      });
      socket = dialed.socket;
      steps.push({
        step: `Fallback SOCKS5 (${outboundTag})`,
        status: 'ok',
        latencyMs: dialed.handshakeMs,
        detail: `Connected via ${nonWebPolicy.customSocksHost}:${nonWebPolicy.customSocksPort}`,
      });
    } else {
      // direct_vps TCP connect
      const tcpStart = performance.now();
      socket = net.connect({ host: parsed.host, port: parsed.port });
      socket.setTimeout(request.timeoutMs);
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
        socket.once('timeout', () => {
          socket.destroy();
          reject(new Error(`Direct TCP connect timed out after ${request.timeoutMs}ms`));
        });
      });
      steps.push({
        step: 'Direct VPS Egress Socket',
        status: 'ok',
        latencyMs: Math.max(1, Math.round(performance.now() - tcpStart)),
        detail: `Direct TCP socket opened to ${parsed.host}:${parsed.port}`,
      });
    }

    if (parsed.scheme === 'tcp') {
      socket.destroy();
      return {
        ok: true,
        checkedAt,
        inputTarget: request.target,
        normalizedTarget: parsed.normalizedTarget,
        scheme: 'tcp',
        host: parsed.host,
        port: parsed.port,
        path: parsed.path,
        poolId: pool.id,
        poolListenAddr,
        mozillaPortAllowed,
        routingDecision,
        outboundTag,
        activeAccountEmail: activeAccount?.email ?? null,
        exitIp: activeAccount?.exitIp ?? null,
        exitCountry: activeAccount?.exitCountry ?? null,
        exitCity: activeAccount?.exitCity ?? null,
        statusCode: null,
        statusText: 'TCP_CONNECTED',
        tlsVersion: null,
        contentType: null,
        responseSnippet: null,
        totalLatencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
        error: null,
        steps,
      };
    }

    const httpRes = await probeHttpOverSocket({
      socket,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      timeoutMs: request.timeoutMs,
    });

    if (httpRes.tlsMs !== null) {
      steps.push({
        step: 'Destination TLS Handshake',
        status: 'ok',
        latencyMs: httpRes.tlsMs,
        detail: `Negotiated ${httpRes.tlsVersion ?? 'TLS 1.3'} with SNI "${parsed.host}"`,
      });
    }

    steps.push({
      step: `${parsed.scheme.toUpperCase()} Response`,
      status: httpRes.statusCode < 500 ? 'ok' : 'warn',
      latencyMs: httpRes.httpMs,
      detail: `HTTP ${httpRes.statusCode} ${httpRes.statusText}${
        httpRes.contentType ? ` (${httpRes.contentType})` : ''
      }`,
    });

    return {
      ok: httpRes.statusCode > 0 && httpRes.statusCode < 500,
      checkedAt,
      inputTarget: request.target,
      normalizedTarget: parsed.normalizedTarget,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      poolId: pool.id,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision,
      outboundTag,
      activeAccountEmail: activeAccount?.email ?? null,
      exitIp: activeAccount?.exitIp ?? null,
      exitCountry: activeAccount?.exitCountry ?? null,
      exitCity: activeAccount?.exitCity ?? null,
      statusCode: httpRes.statusCode,
      statusText: httpRes.statusText,
      tlsVersion: httpRes.tlsVersion,
      contentType: httpRes.contentType,
      responseSnippet: httpRes.snippet,
      totalLatencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
      error: null,
      steps,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    steps.push({
      step: 'Connection Attempt',
      status: 'error',
      latencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
      detail: message,
    });

    return {
      ok: false,
      checkedAt,
      inputTarget: request.target,
      normalizedTarget: parsed.normalizedTarget,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      poolId: pool.id,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision,
      outboundTag,
      activeAccountEmail: activeAccount?.email ?? null,
      exitIp: activeAccount?.exitIp ?? null,
      exitCountry: activeAccount?.exitCountry ?? null,
      exitCity: activeAccount?.exitCity ?? null,
      statusCode: null,
      statusText: null,
      tlsVersion: null,
      contentType: null,
      responseSnippet: null,
      totalLatencyMs: Math.max(1, Math.round(performance.now() - overallStart)),
      error: message,
      steps,
    };
  }
}

function buildSimulatedProbeResult(params: {
  request: ConnectionProbeRequest;
  parsed: ParsedProbeTarget;
  pool: ProxyPool;
  poolListenAddr: string;
  mozillaPortAllowed: boolean;
  routingDecision: ConnectionProbeResult['routingDecision'];
  outboundTag: string;
  activeAccount: FirefoxAccount | null;
  checkedAt: string;
  steps: ConnectionProbeStep[];
}): ConnectionProbeResult {
  const {
    request,
    parsed,
    pool,
    poolListenAddr,
    mozillaPortAllowed,
    routingDecision,
    outboundTag,
    activeAccount,
    checkedAt,
    steps,
  } = params;

  const lowerHost = parsed.host.toLowerCase();
  if (lowerHost.endsWith('.invalid') || lowerHost.includes('unreachable')) {
    steps.push({
      step: 'Firefox Core SOCKS5 + Fastly Tunnel',
      status: 'error',
      latencyMs: 38,
      detail: `NXDOMAIN / host unreachable for "${parsed.host}"`,
    });
    return {
      ok: false,
      checkedAt,
      inputTarget: request.target,
      normalizedTarget: parsed.normalizedTarget,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      poolId: pool.id,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision,
      outboundTag,
      activeAccountEmail: activeAccount?.email ?? null,
      exitIp: activeAccount?.exitIp ?? '185.213.154.72',
      exitCountry: activeAccount?.exitCountry ?? 'NL',
      exitCity: activeAccount?.exitCity ?? 'Amsterdam',
      statusCode: null,
      statusText: null,
      tlsVersion: null,
      contentType: null,
      responseSnippet: null,
      totalLatencyMs: 40,
      error: `Unable to resolve or reach host "${parsed.host}"`,
      steps,
    };
  }

  const exitIp = activeAccount?.exitIp ?? '185.213.154.72';
  const exitCountry = activeAccount?.exitCountry ?? (pool.countryPin ? pool.countryPin.toUpperCase() : 'NL');
  const exitCity = activeAccount?.exitCity ?? 'Amsterdam';

  const socksMs = Math.max(8, (activeAccount?.lastLatencyMs ?? 17) + 3);
  if (routingDecision === 'firefox_chain') {
    steps.push({
      step: 'Firefox Core SOCKS5 + uTLS Fastly Relay',
      status: 'ok',
      latencyMs: socksMs,
      detail: `Tunnel established via ${poolListenAddr} (${pool.transport.toUpperCase()}) using ${
        activeAccount?.email ?? 'Firefox pool'
      } -> Exit ${exitIp} (${exitCountry})`,
    });
  } else {
    steps.push({
      step: `Fallback Outbound (${outboundTag})`,
      status: 'ok',
      latencyMs: 14,
      detail: `Connected to ${parsed.host}:${parsed.port} via ${outboundTag}`,
    });
  }

  let tlsMs = 0;
  let tlsVersion: string | null = null;
  if (parsed.scheme === 'https') {
    tlsMs = 12;
    tlsVersion = 'TLSv1.3';
    steps.push({
      step: 'Destination TLS Handshake',
      status: 'ok',
      latencyMs: tlsMs,
      detail: `Negotiated TLSv1.3 with SNI "${parsed.host}"`,
    });
  }

  if (parsed.scheme === 'tcp') {
    return {
      ok: true,
      checkedAt,
      inputTarget: request.target,
      normalizedTarget: parsed.normalizedTarget,
      scheme: 'tcp',
      host: parsed.host,
      port: parsed.port,
      path: parsed.path,
      poolId: pool.id,
      poolListenAddr,
      mozillaPortAllowed,
      routingDecision,
      outboundTag,
      activeAccountEmail: activeAccount?.email ?? null,
      exitIp,
      exitCountry,
      exitCity,
      statusCode: null,
      statusText: 'TCP_CONNECTED',
      tlsVersion: null,
      contentType: null,
      responseSnippet: null,
      totalLatencyMs: 2 + socksMs,
      error: null,
      steps,
    };
  }

  const httpMs = 15;
  let contentType = 'text/html; charset=utf-8';
  let snippet = `200 OK from ${parsed.host}${parsed.path} via Mozilla Fastly exit ${exitIp} (${exitCity}, ${exitCountry})`;

  if (
    lowerHost.includes('ipify') ||
    lowerHost.includes('ifconfig') ||
    lowerHost.includes('icanhazip') ||
    lowerHost.includes('ip.sb')
  ) {
    contentType = parsed.path.includes('json') ? 'application/json' : 'text/plain';
    snippet = parsed.path.includes('json')
      ? JSON.stringify({ ip: exitIp, country: exitCountry, city: exitCity, asn: 'AS54113 Fastly' })
      : exitIp;
  } else if (lowerHost.includes('cloudflare.com') && parsed.path.includes('trace')) {
    contentType = 'text/plain';
    snippet = `h=${parsed.host}\nip=${exitIp}\nloc=${exitCountry}\ntls=TLSv1.3\nhttp=http/2`;
  }

  steps.push({
    step: `${parsed.scheme.toUpperCase()} Response`,
    status: 'ok',
    latencyMs: httpMs,
    detail: `HTTP 200 OK (${contentType})`,
  });

  return {
    ok: true,
    checkedAt,
    inputTarget: request.target,
    normalizedTarget: parsed.normalizedTarget,
    scheme: parsed.scheme,
    host: parsed.host,
    port: parsed.port,
    path: parsed.path,
    poolId: pool.id,
    poolListenAddr,
    mozillaPortAllowed,
    routingDecision,
    outboundTag,
    activeAccountEmail: activeAccount?.email ?? null,
    exitIp,
    exitCountry,
    exitCity,
    statusCode: 200,
    statusText: 'OK',
    tlsVersion,
    contentType,
    responseSnippet: snippet,
    totalLatencyMs: 2 + socksMs + tlsMs + httpMs,
    error: null,
    steps,
  };
}
