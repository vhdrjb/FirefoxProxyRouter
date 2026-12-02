import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import {
  isPlainVlessBlocked,
  parseVlessShareUri,
  PLAIN_VLESS_BLOCKED_MESSAGE,
  type ParsedVlessShareUri,
} from '@foxrouter/shared';
import { isPrivateOrLoopbackHost } from './connection-tester.js';

/**
 * Local "does this VLESS link work?" tool.
 *
 * Replicates what an Xray client (e.g. v2rayNG) does with a pasted share URI:
 * 1. Parse/normalize the URI.
 * 2. Mirror Xray-core's client-side plain-VLESS rule (fails fast, like the client).
 * 3. Check the inbound listener is accepting TCP connections on this host.
 * 4. Build a throwaway Xray client config (same outbound as the URI), run it on
 *    loopback, and push an HTTPS request through it to a public connectivity-check
 *    endpoint. If data flows, the link's UUID, transport, path, host header and
 *    TLS/REALITY material all line up with the inbound.
 *
 * The dial happens to 127.0.0.1 from the VPS itself — NAT hairpin limits therefore
 * cannot produce a false negative, but external reachability (provider firewall)
 * is still unproven by this tool.
 */

export type VlessTestStepStatus = 'ok' | 'fail' | 'skip' | 'info';

export interface VlessConfigTestStep {
  id: string;
  label: string;
  status: VlessTestStepStatus;
  detail: string;
  durationMs: number;
}

export interface VlessConfigTestResult {
  ok: boolean;
  checkedAt: string;
  durationMs: number;
  target: string;
  dialAddress: string;
  parsed: ParsedVlessShareUri | null;
  parseError: string | null;
  steps: VlessConfigTestStep[];
}

export interface TestVlessShareUriOptions {
  uri: string;
  xrayBinary: string;
  target?: string;
}

const DEFAULT_TARGET = 'https://api.ipify.org/';
const MAX_BODY_BYTES = 8192;

export interface TestTarget {
  url: string;
  scheme: 'http' | 'https';
  host: string;
  port: number;
  path: string;
}

export function parseTestTarget(raw?: string): TestTarget {
  const fallback = DEFAULT_TARGET;
  const input = (raw?.trim() || fallback);
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input) ? input : `https://${input}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error('The test target is not a valid URL.');
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error('The test target must be an http(s) URL.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('The test target has no host.');
  if (isPrivateOrLoopbackHost(host)) {
    throw new Error('Refusing to probe a private/loopback test target.');
  }
  const port = url.port ? Number(url.port) : scheme === 'http' ? 80 : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The test target has an invalid port.');
  }
  return { url: url.toString(), scheme: scheme as 'http' | 'https', host, port, path: `${url.pathname || '/'}${url.search}` };
}

/** Builds the throwaway Xray client config (vnext form) for the given parsed link and local SOCKS port. */
export function buildTestClientConfig(parsed: ParsedVlessShareUri, socksPort: number): Record<string, unknown> {
  const streamSettings: Record<string, unknown> = {
    network: parsed.transport,
    security: parsed.security,
  };
  switch (parsed.transport) {
    case 'xhttp':
      streamSettings.xhttpSettings = {
        path: parsed.path,
        ...(parsed.hostHeader ? { host: parsed.hostHeader } : {}),
        mode: parsed.mode,
      };
      break;
    case 'ws':
      streamSettings.wsSettings = {
        path: parsed.path,
        ...(parsed.hostHeader ? { headers: { Host: parsed.hostHeader } } : {}),
      };
      break;
    case 'httpupgrade':
      streamSettings.httpupgradeSettings = {
        path: parsed.path,
        ...(parsed.hostHeader ? { host: parsed.hostHeader } : {}),
      };
      break;
    case 'grpc':
      streamSettings.grpcSettings = { serviceName: parsed.serviceName };
      break;
    case 'tcp':
    case 'raw':
      break;
  }
  if (parsed.security === 'tls') {
    streamSettings.tlsSettings = {
      serverName: parsed.sni || undefined,
      ...(parsed.alpn ? { alpn: parsed.alpn.split(',').map((item) => item.trim()).filter(Boolean) } : {}),
    };
  } else if (parsed.security === 'reality') {
    streamSettings.realitySettings = {
      serverName: parsed.sni,
      fingerprint: parsed.fingerprint,
      publicKey: parsed.realityPublicKey,
      shortId: parsed.realityShortId,
      ...(parsed.realitySpiderX ? { spiderX: parsed.realitySpiderX } : {}),
    };
  }

  return {
    log: { loglevel: 'warning' },
    inbounds: [
      {
        tag: 'foxrouter-test-socks',
        listen: '127.0.0.1',
        port: socksPort,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: false },
      },
    ],
    outbounds: [
      {
        tag: 'foxrouter-test-proxy',
        protocol: 'vless',
        settings: {
          vnext: [
            {
              address: '127.0.0.1',
              port: parsed.port,
              users: [
                {
                  id: parsed.clientId,
                  encryption: parsed.clientEncryption || 'none',
                  ...(parsed.clientFlow ? { flow: parsed.clientFlow } : {}),
                },
              ],
            },
          ],
        },
        streamSettings,
      },
    ],
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a local test port.'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function probeTcp(host: string, port: number, timeoutMs = 1500): Promise<{ ok: boolean; error: string | null }> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean, error: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, error });
    };
    socket.setTimeout(timeoutMs, () => finish(false, 'Connection timed out'));
    socket.once('connect', () => finish(true, null));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(false, `${error.code ?? 'ERROR'}: ${error.message}`));
  });
}

function waitForPort(
  host: string,
  port: number,
  child: { exitCode: number | null },
  deadlineMs: number,
): Promise<'listening' | 'exited' | 'timeout'> {
  const started = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      if (child.exitCode !== null) {
        resolve('exited');
        return;
      }
      const socket = net.createConnection({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve('listening');
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started >= deadlineMs) resolve('timeout');
        else setTimeout(check, 150);
      });
      socket.setTimeout(1000, () => {
        socket.destroy();
        if (Date.now() - started >= deadlineMs) resolve('timeout');
        else setTimeout(check, 150);
      });
    };
    check();
  });
}

/** Minimal RFC 1928 SOCKS5 CONNECT (no auth, domain ATYP) — just enough for the connectivity check. */
function socks5Connect(
  port: number,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let stage: 'greeting' | 'connect' = 'greeting';
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('SOCKS5 handshake timed out'));
    }, timeoutMs);
    const cleanup = () => clearTimeout(timer);
    const fail = (error: Error) => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
          fail(new Error('The local test client refused no-auth SOCKS5.'));
          return;
        }
        stage = 'connect';
        buffer = Buffer.alloc(0);
        const hostBytes = Buffer.from(targetHost, 'utf8');
        if (hostBytes.length > 255) {
          fail(new Error('Test target hostname is too long for SOCKS5.'));
          return;
        }
        const request = Buffer.alloc(7 + hostBytes.length);
        request[0] = 0x05; // version
        request[1] = 0x01; // CONNECT
        request[2] = 0x00; // reserved
        request[3] = 0x03; // domain
        request[4] = hostBytes.length;
        hostBytes.copy(request, 5);
        request.writeUInt16BE(targetPort, 5 + hostBytes.length);
        socket.write(request);
        return;
      }
      // CONNECT reply: VER REP RSV ATYP ... — wait for enough bytes to know the outcome.
      if (buffer.length < 4) return;
      const atyp = buffer[3];
      let required = 4;
      if (atyp === 0x01) required = 4 + 4 + 2;
      else if (atyp === 0x04) required = 4 + 16 + 2;
      else if (atyp === 0x03) {
        if (buffer.length < 5) return;
        required = 4 + 1 + buffer[4]! + 2;
      } else {
        fail(new Error('The local test client returned an invalid SOCKS5 address type.'));
        return;
      }
      if (buffer.length < required) return;
      cleanup();
      // Keep a no-op error handler so a later raw-socket error cannot crash the process;
      // the TLS layer surfaces its own errors to the caller.
      socket.on('error', () => undefined);
      socket.removeAllListeners('data');
      if (buffer[1] !== 0x00) {
        const errors: Record<number, string> = {
          0x01: 'general SOCKS5 failure',
          0x02: 'SOCKS5 connection not allowed',
          0x03: 'SOCKS5 network unreachable',
          0x04: 'SOCKS5 host unreachable',
          0x05: 'SOCKS5 connection refused',
          0x06: 'SOCKS5 TTL expired',
          0x07: 'SOCKS5 command not supported',
        };
        socket.destroy();
        reject(new Error(`The VLESS outbound failed: ${errors[buffer[1]!] ?? `SOCKS5 error ${buffer[1]}`} — the inbound path is not carrying traffic.`));
        return;
      }
      resolve(socket);
    });
    socket.once('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
  });
}

function httpsGetOverSocket(
  socket: net.Socket,
  target: TestTarget,
  timeoutMs: number,
): Promise<{ statusCode: number | null; snippet: string; exitIp: string | null }> {
  return new Promise((resolve, reject) => {
    const secure = target.scheme === 'https';
    const request = `GET ${target.path} HTTP/1.0\r\nHost: ${target.host}\r\nConnection: close\r\nUser-Agent: foxrouter-config-test\r\n\r\n`;
    let response = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for a response through the tunnel.'));
    }, timeoutMs);
    const cleanup = () => clearTimeout(timer);
    const finish = () => {
      cleanup();
      const text = response.toString('utf8');
      const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/m.exec(text);
      const bodyStart = text.indexOf('\r\n\r\n');
      const body = bodyStart >= 0 ? text.slice(bodyStart + 4).trim() : '';
      const ipMatch = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(body);
      resolve({
        statusCode: statusMatch ? Number(statusMatch[1]) : null,
        snippet: body.replace(/[^\x20-\x7E\n]/g, '').slice(0, 200),
        exitIp: ipMatch ? ipMatch[0] : null,
      });
    };

    const secureSocket = secure
      ? tls.connect({ socket, servername: target.host, ALPNProtocols: ['http/1.1'] }, () => {
          secureSocket.write(request);
        })
      : socket;
    const onData = (chunk: Buffer) => {
      if (response.length < MAX_BODY_BYTES) {
        response = Buffer.concat([response, chunk]).subarray(0, MAX_BODY_BYTES);
      }
    };
    secureSocket.on('data', onData);
    secureSocket.once('end', () => {
      secureSocket.destroy();
      finish();
    });
    secureSocket.once('error', (error: Error) => {
      cleanup();
      reject(error);
    });
    if (!secure) socket.write(request);
  });
}

export async function testVlessShareUri(options: TestVlessShareUriOptions): Promise<VlessConfigTestResult> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const steps: VlessConfigTestStep[] = [];
  const overallDeadline = startedAt + 15000;
  const timeLeft = () => Math.max(500, overallDeadline - Date.now());
  const addStep = (step: VlessConfigTestStep) => {
    steps.push(step);
    return step;
  };
  const stepTime = () => Date.now();

  let target: TestTarget;
  try {
    target = parseTestTarget(options.target);
  } catch (error) {
    return {
      ok: false,
      checkedAt,
      durationMs: Date.now() - startedAt,
      target: options.target || DEFAULT_TARGET,
      dialAddress: '127.0.0.1',
      parsed: null,
      parseError: error instanceof Error ? error.message : String(error),
      steps: [
        { id: 'target', label: 'Validate test target', status: 'fail', detail: error instanceof Error ? error.message : String(error), durationMs: 0 },
      ],
    };
  }

  // Step 1: parse + normalize the pasted URI.
  const parseStarted = stepTime();
  let parsed: ParsedVlessShareUri;
  try {
    parsed = parseVlessShareUri(options.uri);
    addStep({
      id: 'parse',
      label: 'Parse pasted link',
      status: 'ok',
      detail: `VLESS · ${parsed.transport.toUpperCase()} · security=${parsed.security} → ${parsed.endpointHost}:${parsed.port}${parsed.path !== '/' ? ` · path ${parsed.path}` : ''}`,
      durationMs: stepTime() - parseStarted,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addStep({ id: 'parse', label: 'Parse pasted link', status: 'fail', detail: message, durationMs: stepTime() - parseStarted });
    return { ok: false, checkedAt, durationMs: Date.now() - startedAt, target: target.url, dialAddress: '127.0.0.1', parsed: null, parseError: message, steps };
  }

  if (parsed.normalizations.length > 0) {
    addStep({
      id: 'normalizations',
      label: 'Copy artefacts cleaned up',
      status: 'info',
      detail: parsed.normalizations.join(' '),
      durationMs: 0,
    });
  }
  for (const warning of parsed.warnings.filter((w) => w !== PLAIN_VLESS_BLOCKED_MESSAGE)) {
    addStep({ id: 'warning', label: 'Link warning', status: 'info', detail: warning, durationMs: 0 });
  }

  // Step 2: mirror Xray-core's client-side plain-VLESS rule.
  const coreStarted = stepTime();
  const coreBlocked = isPlainVlessBlocked(parsed.endpointHost, parsed.security, parsed.clientEncryption);
  addStep({
    id: 'client-core-check',
    label: 'Xray-core client compatibility',
    status: coreBlocked ? 'fail' : 'ok',
    detail: coreBlocked
      ? PLAIN_VLESS_BLOCKED_MESSAGE
      : parsed.security === 'none'
        ? 'No transport security layer — accepted only because the address is private/loopback/link-local.'
        : `Security layer "${parsed.security}" present — current Xray-core will build this outbound.`,
    durationMs: stepTime() - coreStarted,
  });

  // Step 3: is the inbound listener reachable on this VPS at all?
  const listenerStarted = stepTime();
  const isUdpTransport = parsed.transport === 'kcp' || parsed.transport === 'quic';
  let listenerOk = false;
  if (isUdpTransport) {
    addStep({
      id: 'listener',
      label: 'Local inbound listener (TCP)',
      status: 'skip',
      detail: `${parsed.transport.toUpperCase()} uses UDP — a TCP probe does not apply.`,
      durationMs: stepTime() - listenerStarted,
    });
  } else {
    const probe = await probeTcp('127.0.0.1', parsed.port, Math.min(1500, timeLeft()));
    listenerOk = probe.ok;
    addStep({
      id: 'listener',
      label: 'Local inbound listener (TCP)',
      status: probe.ok ? 'ok' : 'fail',
      detail: probe.ok
        ? `127.0.0.1:${parsed.port} accepts TCP connections.`
        : `127.0.0.1:${parsed.port} refused/ timed out: ${probe.error ?? 'unknown error'} — the inbound is down, on another port, or not created on this panel.`,
      durationMs: stepTime() - listenerStarted,
    });
  }

  // Step 4: end-to-end handshake through a throwaway loopback Xray client.
  let e2eOk = false;
  const e2eApplicable = !coreBlocked && !isUdpTransport && listenerOk;
  if (!e2eApplicable) {
    addStep({
      id: 'end-to-end',
      label: 'End-to-end test through the link',
      status: 'skip',
      detail: coreBlocked
        ? 'Skipped — current Xray-core refuses this outbound (see step above).'
        : isUdpTransport
          ? 'Skipped — UDP transports are not covered by this TCP test.'
          : 'Skipped — the local listener is not reachable.',
      durationMs: 0,
    });
  } else {
    const e2eStarted = stepTime();
    let tempDir: string | null = null;
    let child: import('node:child_process').ChildProcess | null = null;
    try {
      const socksPort = await freePort();
      const config = buildTestClientConfig(parsed, socksPort);
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-vless-test-'));
      const configPath = path.join(tempDir, 'client.json');
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
      let engineLog = '';
      const { spawn } = await import('node:child_process');
      child = spawn(options.xrayBinary, ['run', '-config', configPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tempDir },
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        engineLog = (engineLog + chunk.toString()).slice(-4000);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        engineLog = (engineLog + chunk.toString()).slice(-4000);
      });

      const waitResult = await waitForPort('127.0.0.1', socksPort, child, Math.min(6000, timeLeft()));
      if (waitResult !== 'listening') {
        addStep({
          id: 'end-to-end',
          label: 'End-to-end test through the link',
          status: 'fail',
          detail:
            waitResult === 'exited'
              ? `The test Xray client exited immediately. Engine output: ${engineLog.trim().slice(-500) || '(no output)'}`
              : 'The test Xray client did not start its local SOCKS inbound in time.',
          durationMs: stepTime() - e2eStarted,
        });
      } else {
        const socks = await socks5Connect(socksPort, target.host, target.port, Math.min(5000, timeLeft()));
        const response = await httpsGetOverSocket(socks, target, Math.min(8000, timeLeft()));
        e2eOk = true;
        addStep({
          id: 'end-to-end',
          label: 'End-to-end test through the link',
          status: 'ok',
          detail: `HTTP ${response.statusCode ?? '???'} from ${target.host}${target.path} through VLESS/${parsed.transport}/${parsed.security}.${
            response.exitIp ? ` Exit IP reported by the target: ${response.exitIp}.` : ''
          }${response.snippet && !response.exitIp ? ` Body: ${response.snippet.slice(0, 80)}` : ''}`,
          durationMs: stepTime() - e2eStarted,
        });
      }
    } catch (error) {
      addStep({
        id: 'end-to-end',
        label: 'End-to-end test through the link',
        status: 'fail',
        detail: error instanceof Error ? error.message : String(error),
        durationMs: stepTime() - e2eStarted,
      });
    } finally {
      if (child && child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best effort — the OS temp directory is recreated by the next run.
        }
      }
    }
  }

  addStep({
    id: 'scope',
    label: 'What this proves — and what it cannot',
    status: 'info',
    detail:
      'The handshake test runs from this VPS over loopback, so it verifies the link matches the inbound (UUID, transport, path, host header, TLS/REALITY keys). It cannot prove that a client on your phone/network can reach this port — that needs an external network test and your provider/cloud firewall to allow it.',
    durationMs: 0,
  });

  const failed = steps.some((step) => step.status === 'fail');
  return {
    ok: !failed && (e2eOk || isUdpTransport),
    checkedAt,
    durationMs: Date.now() - startedAt,
    target: target.url,
    dialAddress: '127.0.0.1',
    parsed,
    parseError: null,
    steps,
  };
}
