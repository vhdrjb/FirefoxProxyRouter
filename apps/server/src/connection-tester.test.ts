import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionProbeResult } from '@foxrouter/shared';
import {
  isPrivateOrLoopbackHost,
  parseProbeTarget,
} from './engine/connection-tester.js';
import { createServer } from './index.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-conn-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Connection Tester — Target Parsing, SSRF Protection & API Probe', () => {
  it('parses URLs, bare domains, IPv4/IPv6 host:port, and tcp:// inputs cleanly', () => {
    const urlRes = parseProbeTarget('https://api.ipify.org?format=json', 'auto');
    expect(urlRes.scheme).toBe('https');
    expect(urlRes.host).toBe('api.ipify.org');
    expect(urlRes.port).toBe(443);
    expect(urlRes.path).toBe('/?format=json');

    const bareHost = parseProbeTarget('cloudflare.com/cdn-cgi/trace', 'auto');
    expect(bareHost.scheme).toBe('https');
    expect(bareHost.host).toBe('cloudflare.com');
    expect(bareHost.port).toBe(443);
    expect(bareHost.path).toBe('/cdn-cgi/trace');

    const nonWebPort = parseProbeTarget('github.com:22', 'auto');
    expect(nonWebPort.scheme).toBe('tcp');
    expect(nonWebPort.host).toBe('github.com');
    expect(nonWebPort.port).toBe(22);

    const ipv6Target = parseProbeTarget('[2606:4700:4700::1111]:8443', 'auto');
    expect(ipv6Target.scheme).toBe('https');
    expect(ipv6Target.host).toBe('2606:4700:4700::1111');
    expect(ipv6Target.port).toBe(8443);
  });

  it('detects loopback, RFC1918, link-local, and IPv6 bogon targets for SSRF protection', () => {
    expect(isPrivateOrLoopbackHost('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackHost('localhost')).toBe(true);
    expect(isPrivateOrLoopbackHost('10.0.0.5')).toBe(true);
    expect(isPrivateOrLoopbackHost('172.20.1.2')).toBe(true);
    expect(isPrivateOrLoopbackHost('192.168.1.1')).toBe(true);
    expect(isPrivateOrLoopbackHost('169.254.169.254')).toBe(true);
    expect(isPrivateOrLoopbackHost('::1')).toBe(true);
    expect(isPrivateOrLoopbackHost('fd00::1')).toBe(true);

    expect(isPrivateOrLoopbackHost('1.1.1.1')).toBe(false);
    expect(isPrivateOrLoopbackHost('github.com')).toBe(false);
    expect(isPrivateOrLoopbackHost('2606:4700:4700::1111')).toBe(false);
  });

  it('evaluates Firefox chain HTTPS probes, SSRF blocks, and Non-Web Port policies via /api/routing/connection-test', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo, coreBridge } = await createServer({ dataDir });
    coreBridge.seedSimulatedAccount({
      id: 'fx-probe-1',
      email: 'probe-exit@mozilla-test.org',
      status: 'active',
      exitIp: '185.213.154.99',
      exitCountry: 'SE',
      exitCity: 'Stockholm',
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    // 1. Allowed HTTPS web target -> succeeds through Firefox Chain & returns Exit IP
    const webProbe = await app.inject({
      method: 'POST',
      url: '/api/routing/connection-test',
      headers: { authorization: `Bearer ${token}` },
      payload: { target: 'https://api.ipify.org?format=json', poolId: 'pool-default' },
    });
    expect(webProbe.statusCode).toBe(200);
    const webBody = webProbe.json<ConnectionProbeResult>();
    expect(webBody.ok).toBe(true);
    expect(webBody.routingDecision).toBe('firefox_chain');
    expect(webBody.outboundTag).toBe('firefox-pool-default');
    expect(webBody.statusCode).toBe(200);
    expect(webBody.exitIp).toBe('185.213.154.99');
    expect(webBody.responseSnippet).toContain('185.213.154.99');

    // 2. Private/loopback SSRF attempt -> strictly blocked by bogon guard
    const ssrfProbe = await app.inject({
      method: 'POST',
      url: '/api/routing/connection-test',
      headers: { authorization: `Bearer ${token}` },
      payload: { target: 'http://127.0.0.1:2053' },
    });
    expect(ssrfProbe.statusCode).toBe(200);
    const ssrfBody = ssrfProbe.json<ConnectionProbeResult>();
    expect(ssrfBody.ok).toBe(false);
    expect(ssrfBody.routingDecision).toBe('blocked_ssrf');
    expect(ssrfBody.outboundTag).toBe('block-blackhole');

    // 3. Non-web port (:22) under default Strict Block -> blocked_non_web_port
    const sshStrict = await app.inject({
      method: 'POST',
      url: '/api/routing/connection-test',
      headers: { authorization: `Bearer ${token}` },
      payload: { target: 'tcp://github.com:22' },
    });
    const sshStrictBody = sshStrict.json<ConnectionProbeResult>();
    expect(sshStrictBody.ok).toBe(false);
    expect(sshStrictBody.routingDecision).toBe('blocked_non_web_port');

    // 4. Switch Non-Web Policy to direct_vps -> Non-web port (:22) succeeds via fallback_direct_vps
    await app.inject({
      method: 'PUT',
      url: '/api/routing/non-web-policy',
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'direct_vps', blockAds: true, blockPrivateRanges: true },
    });

    const sshFallback = await app.inject({
      method: 'POST',
      url: '/api/routing/connection-test',
      headers: { authorization: `Bearer ${token}` },
      payload: { target: 'github.com:22' },
    });
    const sshFallbackBody = sshFallback.json<ConnectionProbeResult>();
    expect(sshFallbackBody.ok).toBe(true);
    expect(sshFallbackBody.routingDecision).toBe('fallback_direct_vps');
    expect(sshFallbackBody.outboundTag).toBe('direct-vps');

    // 5. History endpoint records recent probes
    const histRes = await app.inject({
      method: 'GET',
      url: '/api/routing/connection-test/history',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.json<{ history: ConnectionProbeResult[] }>().history.length).toBe(4);

    await app.close();
  });
});
