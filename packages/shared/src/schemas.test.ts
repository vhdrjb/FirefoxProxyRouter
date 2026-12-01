import { describe, expect, it } from 'vitest';
import {
  CloudflareConfigSchema,
  FIREFOX_DEFAULT_QUOTA_BYTES,
  FirefoxAccountSchema,
  LiveTelemetryFrameSchema,
  MOZILLA_ALLOWED_TCP_PORTS,
  MOZILLA_ALLOWED_UDP_PORTS,
  NonWebPortPolicySchema,
  ProxyPoolSchema,
  V2RayInboundSchema,
  WiseSwitchPolicySchema,
  XuiMigrationPreviewSchema,
} from './index.js';

describe('@foxrouter/shared domain schemas', () => {
  it('validates FirefoxAccountSchema with 50 GiB default limit', () => {
    const parsed = FirefoxAccountSchema.parse({
      id: 'fx-01',
      email: 'node1@example.com',
      status: 'active',
      usedBytes: 12 * 1024 * 1024 * 1024,
      priority: 0,
      updatedAt: '2026-11-30T08:00:00.000Z',
    });

    expect(parsed.limitBytes).toBe(FIREFOX_DEFAULT_QUOTA_BYTES);
    expect(parsed.poolId).toBe('pool-default');
    expect(parsed.enabled).toBe(true);
  });

  it('defaults Wise-Switch to capacity-exhausted rotation and allows a 100% threshold', () => {
    const defaults = WiseSwitchPolicySchema.parse({});
    expect(defaults.thresholdPercent).toBe(100);
    expect(defaults.strategy).toBe('capacity_only');

    expect(() => WiseSwitchPolicySchema.parse({ thresholdPercent: 40 })).toThrow();
    expect(WiseSwitchPolicySchema.parse({ thresholdPercent: 100 }).thresholdPercent).toBe(100);
  });

  it('locks ProxyPoolSchema listenHost to 127.0.0.1 for VPS host route safety', () => {
    const pool = ProxyPoolSchema.parse({
      id: 'pool-default',
      name: 'Master Waterfall Pool',
      listenPort: 10810,
      socksUsername: 'foxrouter',
      isDefault: true,
    });
    expect(pool.listenHost).toBe('127.0.0.1');

    expect(() =>
      ProxyPoolSchema.parse({
        id: 'unsafe-pool',
        name: 'Exposed',
        listenHost: '0.0.0.0',
        listenPort: 10810,
        socksUsername: 'foxrouter',
      }),
    ).toThrow();
  });

  it('validates 3x-ui V2Ray protocols, Mozilla port constants, and NonWebPortPolicy', () => {
    expect(MOZILLA_ALLOWED_TCP_PORTS).toBe('80,443,8080,8443');
    expect(MOZILLA_ALLOWED_UDP_PORTS).toContain('49152-65534');

    const policy = NonWebPortPolicySchema.parse({ mode: 'warp_fallback' });
    expect(policy.blockPrivateRanges).toBe(true);

    const inbound = V2RayInboundSchema.parse({
      id: 1,
      remark: 'Stealth XHTTP CF',
      tag: 'in-xhttp-1',
      port: 24001,
      listen: '127.0.0.1',
      protocol: 'vless',
      transport: 'xhttp',
      security: 'none',
    });
    expect(inbound.listen).toBe('127.0.0.1');
  });

  it('validates x-ui.db migration preview & Cloudflare config contracts', () => {
    const cf = CloudflareConfigSchema.parse({
      mode: 'direct_dns',
      rootDomain: 'example.com',
      panelHostname: 'panel.example.com',
      publicIp: '198.51.100.42',
      dnsOnly: true,
    });
    expect(cf.dnsOnly).toBe(true);
    expect(cf.publicIp).toBe('198.51.100.42');

    const preview = XuiMigrationPreviewSchema.parse({
      previewId: 'prev-123',
      sourceFilename: 'x-ui.db',
      fileSizeBytes: 262144,
      detectedSchemaVersion: 'v3',
      totalInbounds: 2,
      totalClients: 15,
      totalPreservedTrafficBytes: 9876543210,
      inbounds: [
        {
          sourceId: 1,
          remark: 'VLESS-WS',
          tag: 'inbound-443',
          port: 8443,
          listen: '0.0.0.0',
          protocol: 'vless',
          transport: 'ws',
          security: 'tls',
          enable: true,
          clientCount: 10,
          upBytes: 1000,
          downBytes: 2000,
          hasPortConflict: false,
          preserveKeysSummary: '10 client UUIDs & subIds preserved',
        },
      ],
      tlsCertRequirements: [],
      subscriptionConfig: {
        subEnable: true,
        subPort: 2096,
        subPath: '/sub/',
      },
      warnings: [],
      scannedAt: '2026-11-30T08:00:00.000Z',
    });

    expect(preview.detectedSchemaVersion).toBe('v3');
  });

  it('validates LiveTelemetryFrameSchema', () => {
    const frame = LiveTelemetryFrameSchema.parse({
      timestamp: '2026-11-30T08:00:02.000Z',
      upBps: 1_250_000,
      downBps: 18_500_000,
      activeConnections: 42,
      onlineV2RayClients: 9,
      activeAccountId: 'fx-01',
      activeAccountEmail: 'node1@example.com',
      activeAccountQuotaPercent: 34.2,
      exitIp: '151.101.65.91',
      exitCountryCode: 'nl',
      exitCity: 'Amsterdam',
      exitLatencyMs: 19,
      poolSummary: {
        totalAccounts: 6,
        healthyAccounts: 5,
        totalLimitBytes: 6 * FIREFOX_DEFAULT_QUOTA_BYTES,
        totalUsedBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
        totalRemainingBytes: 5 * FIREFOX_DEFAULT_QUOTA_BYTES,
        burnRateBytesPerDay: 8 * 1024 * 1024 * 1024,
        estimatedDepletionDays: 31.25,
      },
      vpsHealth: {
        cpuPercent: 11.4,
        memoryUsedBytes: 512 * 1024 * 1024,
        memoryTotalBytes: 4096 * 1024 * 1024,
        uptimeSeconds: 864000,
        loadAvg1m: 0.24,
        tcpBbrEnabled: true,
        osRelease: 'Ubuntu 24.04.1 LTS',
      },
    });

  });
});
