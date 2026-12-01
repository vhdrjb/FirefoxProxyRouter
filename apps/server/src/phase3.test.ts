import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIREFOX_DEFAULT_QUOTA_BYTES,
  MOZILLA_ALLOWED_TCP_PORTS,
  MOZILLA_ALLOWED_UDP_PORTS,
  NonWebPortPolicySchema,
  ProxyPoolSchema,
  V2RayInboundSchema,
  WiseSwitchPolicySchema,
} from '@foxrouter/shared';
import { compileXrayRoutingTemplate } from './engine/xray-routing-compiler.js';
import { evaluatePoolSwitchDecision } from './engine/wise-switcher.js';
import { createServer } from './index.js';
import { generateClientShareLinks } from './v2ray/link-generator.js';

const GIB = 1024 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-phase3-'));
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

describe('Phase 3 — TASK-3.1: Wise-Switching Multi-Strategy Engine', () => {
  it('evaluates waterfall, earliest_reset, balanced, and last-standing-account override accurately', () => {
    const nowMs = Date.parse('2026-11-30T12:00:00Z');
    const baseAccount = (
      id: string,
      priority: number,
      usedGb: number,
      resetDaysFromNow: number,
      status: 'active' | 'ready' | 'quota_exhausted' = 'ready',
    ) => ({
      id,
      email: `${id}@example.com`,
      status,
      usedBytes: Math.round(usedGb * GIB),
      limitBytes: FIREFOX_DEFAULT_QUOTA_BYTES, // 50 GiB
      unlimited: false,
      resetAt: new Date(nowMs + resetDaysFromNow * 24 * 3600 * 1000).toISOString(),
      poolId: 'pool-default',
      priority,
      enabled: true,
      lastLatencyMs: 15,
      exitIp: '185.213.154.72',
      exitCountry: 'NL',
      exitCity: 'Amsterdam',
      failureCode: null,
      notes: '',
      tags: [],
      updatedAt: new Date(nowMs).toISOString(),
    });

    // 1. Waterfall at 94.4% (47.2 GiB / 50 GiB) -> switches to priority #1
    const waterfallDecision = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('acc-1', 0, 47.2, 20, 'active'),
        baseAccount('acc-2', 1, 5.0, 25, 'ready'),
        baseAccount('acc-3', 2, 0.0, 2, 'ready'),
      ],
      activeAccountId: 'acc-1',
      policy: WiseSwitchPolicySchema.parse({ strategy: 'waterfall', thresholdPercent: 94 }),
      nowMs,
    });
    expect(waterfallDecision.shouldSwitch).toBe(true);
    expect(waterfallDecision.targetAccount?.id).toBe('acc-2');
    expect(waterfallDecision.reason).toBe('threshold_reached');

    // Capacity-only mode does not rotate early at the historical 94% soft threshold.
    const capacityNotYetExhausted = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('capacity-active', 0, 49.5, 20, 'active'),
        baseAccount('capacity-standby', 1, 49.0, 25, 'ready'),
      ],
      activeAccountId: 'capacity-active',
      policy: WiseSwitchPolicySchema.parse({ strategy: 'capacity_only' }),
      nowMs,
    });
    expect(capacityNotYetExhausted.shouldSwitch).toBe(false);

    const capacityExhausted = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('capacity-active', 0, 50.0, 20, 'active'),
        baseAccount('capacity-standby', 1, 49.0, 25, 'ready'),
      ],
      activeAccountId: 'capacity-active',
      policy: WiseSwitchPolicySchema.parse({ strategy: 'capacity_only' }),
      nowMs,
    });
    expect(capacityExhausted.shouldSwitch).toBe(true);
    expect(capacityExhausted.reason).toBe('quota_exhausted');

    // 2. Earliest Monthly Reset -> picks acc-3 (resets in 2 days) over acc-1 (resets in 20 days)
    const earliestResetDecision = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('acc-1', 0, 10.0, 20, 'active'),
        baseAccount('acc-2', 1, 5.0, 25, 'ready'),
        baseAccount('acc-3', 2, 12.0, 2, 'ready'),
      ],
      activeAccountId: 'acc-1',
      policy: WiseSwitchPolicySchema.parse({ strategy: 'earliest_reset', thresholdPercent: 94 }),
      nowMs,
    });
    expect(earliestResetDecision.shouldSwitch).toBe(true);
    expect(earliestResetDecision.targetAccount?.id).toBe('acc-3');
    expect(earliestResetDecision.reason).toBe('earliest_reset_optimization');

    // 3. Balanced Load -> switches after 5 GiB slice consumed on active account
    const balancedDecision = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('acc-1', 0, 16.0, 15, 'active'),
        baseAccount('acc-2', 1, 4.0, 15, 'ready'),
      ],
      activeAccountId: 'acc-1',
      activeSliceBaselineBytes: 10 * GIB, // consumed 6 GiB in current slice >= 5 GiB
      policy: WiseSwitchPolicySchema.parse({
        strategy: 'balanced',
        balancedRotationGb: 5,
        thresholdPercent: 94,
      }),
      nowMs,
    });
    expect(balancedDecision.shouldSwitch).toBe(true);
    expect(balancedDecision.targetAccount?.id).toBe('acc-2');
    expect(balancedDecision.reason).toBe('balanced_slice_rotation');

    // 4. Last-Standing Override -> at 96% (48 GiB) with ZERO healthy standby accounts, stays active up to 100%!
    const lastStanding = evaluatePoolSwitchDecision({
      accounts: [
        baseAccount('acc-last', 0, 48.0, 10, 'active'),
        baseAccount('acc-exhausted', 1, 50.0, 8, 'quota_exhausted'),
      ],
      activeAccountId: 'acc-last',
      policy: WiseSwitchPolicySchema.parse({
        strategy: 'waterfall',
        thresholdPercent: 94,
        allowLastAccountTo100Percent: true,
      }),
      nowMs,
    });
    expect(lastStanding.shouldSwitch).toBe(false);
    expect(lastStanding.lastStandingOverride).toBe(true);
  });

  it('switches active account in <500ms at the configured soft threshold, auto-heals expired resetAt, and processes bulk OTP queue', async () => {
    const dataDir = makeTempDir();
    const { app, coreBridge, wiseSwitcher, settingsRepo, bootInfo } = await createServer({ dataDir });
    settingsRepo.saveWiseSwitchPolicy(
      WiseSwitchPolicySchema.parse({ strategy: 'waterfall', thresholdPercent: 95 }),
    );

    const acc1 = coreBridge.seedSimulatedAccount({
      id: 'fx-primary',
      email: 'primary@mozilla.test',
      priority: 0,
      usedBytes: Math.round(47.5 * GIB), // 95% > 94% soft threshold
      status: 'active',
    });
    const acc2 = coreBridge.seedSimulatedAccount({
      id: 'fx-standby',
      email: 'standby@mozilla.test',
      priority: 1,
      usedBytes: Math.round(2 * GIB),
      status: 'ready',
    });
    const accExpired = coreBridge.seedSimulatedAccount({
      id: 'fx-reset-due',
      email: 'resetdue@mozilla.test',
      priority: 2,
      usedBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
      status: 'quota_exhausted',
      resetAt: new Date(Date.now() - 3600 * 1000).toISOString(), // Reset passed 1h ago
    });

    const emitted: unknown[] = [];
    wiseSwitcher.on('switch', (e) => emitted.push(e));

    const t0 = performance.now();
    const events = await wiseSwitcher.reconcileAllPools();
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(500);
    expect(events.length).toBe(1);
    expect(events[0]?.fromAccountId).toBe(acc1.id);
    expect(events[0]?.toAccountId).toBe(acc2.id);
    expect(events[0]?.reason).toBe('threshold_reached');
    expect(emitted.length).toBe(1);

    // Verify accExpired auto-healed its monthly quota back to 0 usedBytes!
    const mergedAfter = await wiseSwitcher.getMergedAccounts();
    const healed = mergedAfter.find((a) => a.id === accExpired.id);
    expect(healed?.usedBytes).toBe(0);
    expect(healed?.status).toBe('ready');

    // Verify Bulk Account Queue (direct + OTP challenge) via REST API
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const { token } = loginRes.json<{ token: string }>();

    const bulkRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/bulk',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        entries: [
          { email: 'instant@mozilla.test', password: 'pw1', poolId: 'pool-default', tags: [] },
          { email: 'user+otp@mozilla.test', password: 'pw2', poolId: 'pool-default', tags: [] },
        ],
      },
    });
    expect(bulkRes.statusCode).toBe(200);
    const queue = bulkRes.json<{
      queue: Array<{ email: string; status: string; challengeType: string | null; signInSessionId: string | null }>;
    }>().queue;

    expect(queue.find((q) => q.email === 'instant@mozilla.test')?.status).toBe('completed');
    const otpItem = queue.find((q) => q.email === 'user+otp@mozilla.test');
    expect(otpItem?.status).toBe('needs_challenge');
    expect(otpItem?.challengeType).toBe('email_code');

    // Complete OTP challenge via REST API
    const verifyRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/signin/${otpItem!.signInSessionId}/verify`,
      headers: { authorization: `Bearer ${token}` },
      payload: { code: '123456' },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json<{ state: string }>().state).toBe('completed');

    await app.close();
  });
});

describe('Phase 3 — TASK-3.2: Xray Outbound & Port-Fallback Compiler', () => {
  it('places SSRF bogon rules first, routes Mozilla TCP/UDP ports to 127.0.0.1:10810, and toggles non-web catch-all', () => {
    const defaultPool = ProxyPoolSchema.parse({
      id: 'pool-default',
      name: 'Primary',
      listenHost: '127.0.0.1',
      listenPort: 10810,
      socksUsername: 'foxrouter',
      isDefault: true,
    });
    const dePool = ProxyPoolSchema.parse({
      id: 'pool-de',
      name: 'Germany Exit',
      listenHost: '127.0.0.1',
      listenPort: 10811,
      socksUsername: 'foxrouter',
      countryPin: 'de',
      isDefault: false,
    });

    const strictCompiled = compileXrayRoutingTemplate({
      pools: [
        { pool: defaultPool, socksPassword: 'secret-1' },
        { pool: dePool, socksPassword: 'secret-2' },
      ],
      nonWebPolicy: NonWebPortPolicySchema.parse({ mode: 'strict_block', blockAds: true }),
      inbounds: [
        V2RayInboundSchema.parse({
          id: 1,
          remark: 'DE-Pinned-VLESS',
          tag: 'inbound-8443',
          port: 8443,
          protocol: 'vless',
          targetPoolId: 'pool-de',
        }),
      ],
    });

    // Verify outbounds contain both loopback SOCKS5 pools
    expect(strictCompiled.outbounds[0]?.tag).toBe('firefox-pool-default');
    expect(strictCompiled.outbounds.some((o) => o.tag === 'firefox-pool-pool-de')).toBe(true);

    const rules = strictCompiled.routing.rules;
    // Rule 0 = api, Rule 1 = SSRF bogon protection -> MUST precede all firefox/direct rules!
    const bogonIdx = rules.findIndex((r) => r.ip?.includes('geoip:private'));
    const mozillaTcpIdx = rules.findIndex(
      (r) => r.outboundTag === 'firefox-pool-default' && r.port === MOZILLA_ALLOWED_TCP_PORTS,
    );
    const mozillaUdpIdx = rules.findIndex(
      (r) => r.outboundTag === 'firefox-pool-default' && r.port === MOZILLA_ALLOWED_UDP_PORTS,
    );
    expect(bogonIdx).toBe(1);
    expect(bogonIdx).toBeLessThan(mozillaTcpIdx);
    expect(mozillaTcpIdx).toBeGreaterThan(0);
    expect(mozillaUdpIdx).toBeGreaterThan(0);

    // Custom pool pin precedes default pool rule
    const pinnedIdx = rules.findIndex((r) => r.outboundTag === 'firefox-pool-pool-de');
    expect(pinnedIdx).toBeGreaterThan(bogonIdx);
    expect(pinnedIdx).toBeLessThan(mozillaTcpIdx);

    // Final catch-all in strict_block mode -> block-blackhole
    expect(rules.at(-1)?.outboundTag).toBe('block-blackhole');

    // Toggle to direct_vps mode -> catch-all becomes direct-vps
    const directCompiled = compileXrayRoutingTemplate({
      pools: [{ pool: defaultPool, socksPassword: 'secret-1' }],
      nonWebPolicy: NonWebPortPolicySchema.parse({ mode: 'direct_vps' }),
    });
    expect(directCompiled.routing.rules.at(-1)?.outboundTag).toBe('direct-vps');
  });
});

describe('Phase 3 — TASK-3.3 & TASK-3.4: Universal Share Links, Subscriptions & Telemetry', () => {
  it('generates standards-compliant direct VLESS+REALITY, VLESS+XHTTP, VMess, Trojan, HY2, TUIC, WG & SS-2022 URIs', () => {
    const baseClient = {
      id: 'b831381d-6324-4d53-ad4f-8cda48b30811',
      inboundId: 1,
      email: 'alice',
      secret: 'b831381d-6324-4d53-ad4f-8cda48b30811',
      flow: 'xtls-rprx-vision',
      subId: 'sub-alice-01',
      tgId: '',
      upBytes: 1024,
      downBytes: 2048,
      totalBytes: 50 * GIB,
      expiryTime: 1800000000000,
      limitIp: 2,
      resetDays: 0,
      enable: true,
      online: true,
    };

    // 1. VLESS + REALITY direct
    const vlessReality = V2RayInboundSchema.parse({
      id: 1,
      remark: 'Stealth-REALITY',
      tag: 'inbound-443',
      port: 443,
      protocol: 'vless',
      transport: 'tcp',
      security: 'reality',
      sni: 'www.microsoft.com',
      realityPublicKey: 'PUBKEY_XYZ',
      realityShortId: 'a1b2',
    });
    const realityLinks = generateClientShareLinks(vlessReality, baseClient, {
      publicHost: '203.0.113.10',
    });
    expect(realityLinks[0]?.uri).toContain('vless://b831381d-6324-4d53-ad4f-8cda48b30811@203.0.113.10:443?');
    expect(realityLinks[0]?.uri).toContain('security=reality');
    expect(realityLinks[0]?.uri).toContain('pbk=PUBKEY_XYZ');
    expect(realityLinks[0]?.uri).toContain('flow=xtls-rprx-vision');

    // 2. VLESS + XHTTP connects directly to its configured VPS host and port.
    const vlessCfTunnel = V2RayInboundSchema.parse({
      id: 2,
      remark: 'CF-ZeroTrust',
      tag: 'inbound-20881',
      listen: '127.0.0.1',
      port: 20881,
      protocol: 'vless',
      transport: 'xhttp',
      security: 'none',
      path: '/xhttp-stealth',
    });
    const directLinks = generateClientShareLinks(vlessCfTunnel, baseClient, { publicHost: '203.0.113.10' });
    expect(directLinks).toHaveLength(1);
    expect(directLinks[0]?.uri).toContain('@203.0.113.10:20881?');
    expect(directLinks[0]?.uri).toContain('security=none');
    expect(directLinks[0]?.uri).not.toContain('edge.example.com');

    // 3. VMess + WS, Trojan, Hysteria2, TUIC v5, AmneziaWG (.conf), Shadowsocks-2022
    const vmessUri = generateClientShareLinks(
      V2RayInboundSchema.parse({ id: 3, remark: 'VMessWS', tag: 'in-3', port: 8080, protocol: 'vmess', transport: 'ws', path: '/ws' }),
      baseClient,
      { publicHost: '203.0.113.10' },
    )[0]!.uri;
    expect(vmessUri.startsWith('vmess://')).toBe(true);
    const decodedVmess = JSON.parse(Buffer.from(vmessUri.slice('vmess://'.length), 'base64').toString('utf8')) as Record<string, string>;
    expect(decodedVmess.net).toBe('ws');
    expect(decodedVmess.path).toBe('/ws');

    const hy2Uri = generateClientShareLinks(
      V2RayInboundSchema.parse({ id: 4, remark: 'HY2', tag: 'in-4', port: 8443, protocol: 'hysteria', sni: 'cdn.example.com' }),
      baseClient,
      { publicHost: '203.0.113.10' },
    )[0]!.uri;
    expect(hy2Uri.startsWith('hysteria2://')).toBe(true);

    const tuicUri = generateClientShareLinks(
      V2RayInboundSchema.parse({ id: 5, remark: 'TUIC5', tag: 'in-5', port: 9443, protocol: 'tuic', sni: 'tuic.example.com' }),
      baseClient,
      { publicHost: '203.0.113.10' },
    )[0]!.uri;
    expect(tuicUri.startsWith('tuic://')).toBe(true);
    expect(tuicUri).toContain('congestion_control=bbr');

    const awgLink = generateClientShareLinks(
      V2RayInboundSchema.parse({
        id: 6,
        remark: 'AWG',
        tag: 'in-6',
        port: 51820,
        protocol: 'amneziawg',
        rawSettingsJson: JSON.stringify({ pubKey: 'SRV_PUB_123', Jc: 4, Jmin: 40, Jmax: 70 }),
      }),
      baseClient,
      { publicHost: '203.0.113.10' },
    )[0]!;
    expect(awgLink.uri.startsWith('wireguard://')).toBe(true);
    expect(awgLink.wireguardConf).toContain('Jc = 4');
    expect(awgLink.wireguardConf).toContain('PublicKey = SRV_PUB_123');

    const ss2022Link = generateClientShareLinks(
      V2RayInboundSchema.parse({
        id: 7,
        remark: 'SS2022',
        tag: 'in-7',
        port: 9000,
        protocol: 'shadowsocks',
        rawSettingsJson: JSON.stringify({ method: '2022-blake3-aes-128-gcm', password: 'SERVER_KEY_B64' }),
      }),
      { ...baseClient, secret: 'USER_KEY_B64' },
      { publicHost: '203.0.113.10' },
    )[0]!;
    expect(ss2022Link.uri.startsWith('ss://')).toBe(true);
  });

  it('serves Base64 & Clash YAML subscriptions with Subscription-Userinfo headers and <30ms telemetry history', async () => {
    const dataDir = makeTempDir();
    const { app, coreBridge, threeXUiBridge, telemetry, bootInfo } = await createServer({
      dataDir,
    });

    coreBridge.seedSimulatedAccount({
      id: 'fx-1',
      email: 'acct1@mozilla.test',
      usedBytes: 10 * GIB,
      status: 'active',
    });

    await threeXUiBridge.addInbound({
      remark: 'Main-VLESS-WS',
      port: 20530,
      protocol: 'vless',
      transport: 'ws',
      security: 'none',
      path: '/vless',
      clients: [
        {
          id: '11111111-2222-3333-4444-555555555555',
          email: 'bob@client.test',
          subId: 'bobsub123',
          upBytes: 500_000_000,
          downBytes: 1_500_000_000,
          totalBytes: 20 * GIB,
          expiryTime: 1893456000000,
        },
      ],
    });

    // 1. Base64 subscription response
    const subB64 = await app.inject({
      method: 'GET',
      url: '/sub/bobsub123',
      headers: { 'user-agent': 'v2rayNG/1.8.19' },
    });
    expect(subB64.statusCode).toBe(200);
    expect(subB64.headers['subscription-userinfo']).toContain('upload=500000000; download=1500000000');
    const decodedLines = Buffer.from(subB64.body, 'base64').toString('utf8');
    expect(decodedLines).toContain('vless://11111111-2222-3333-4444-555555555555@localhost:20530');

    // 2. ClashMeta YAML subscription response
    const subClash = await app.inject({
      method: 'GET',
      url: '/sub/bobsub123',
      headers: { 'user-agent': 'ClashMeta/v1.18.0' },
    });
    expect(subClash.statusCode).toBe(200);
    expect(subClash.headers['content-type']).toContain('text/yaml');
    expect(subClash.body).toContain('proxies:');
    expect(subClash.body).toContain('localhost');

    // 3. Telemetry sampling + rollups + <30ms history query
    await telemetry.sampleOnce();
    coreBridge.simulateTrafficDelta('pool-default', 25_000_000, 125_000_000, 14);
    const liveFrame = await telemetry.sampleOnce();
    expect(liveFrame.activeConnections).toBe(14);
    expect(liveFrame.poolSummary.burnRateBytesPerDay).toBeGreaterThan(0);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    for (const range of ['1h', '24h', '7d', '30d'] as const) {
      const tStart = performance.now();
      const histRes = await app.inject({
        method: 'GET',
        url: `/api/telemetry/history?range=${range}`,
        headers: { authorization: `Bearer ${token}` },
      });
      const queryDuration = performance.now() - tStart;
      expect(histRes.statusCode).toBe(200);
      expect(queryDuration).toBeLessThan(30);
      const body = histRes.json<{ points: unknown[] }>();
      expect(body.points.length).toBeGreaterThan(0);
    }

    await app.close();
  });
});
