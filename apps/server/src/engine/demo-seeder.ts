import { FIREFOX_DEFAULT_QUOTA_BYTES } from '@foxrouter/shared';
import type { FirefoxCoreBridge } from '../bridges/firefox-core.bridge.js';
import type { ThreeXUiBridge } from '../bridges/threexui.bridge.js';
import type { CloudflareTunnelSupervisor } from '../cloudflare/tunnel-supervisor.js';
import type { TelemetryCollector } from './telemetry.js';
import type { WiseSwitcherSupervisor } from './wise-switcher.js';

const GIB = 1024 * 1024 * 1024;

/**
 * Populates realistic multi-account Firefox VPN pools, V2Ray inbounds, Cloudflare Tunnel stealth,
 * and 24h historical rollups when `FOXROUTER_DEMO_SEED=1` is enabled in dev/preview mode.
 */
export async function seedInteractiveDemoEnvironment(deps: {
  coreBridge: FirefoxCoreBridge;
  threeXUiBridge: ThreeXUiBridge;
  wiseSwitcher: WiseSwitcherSupervisor;
  telemetry: TelemetryCollector;
  cfTunnelSupervisor: CloudflareTunnelSupervisor;
}): Promise<() => void> {
  const { coreBridge, threeXUiBridge, wiseSwitcher, telemetry, cfTunnelSupervisor } = deps;

  const existingAccounts = await coreBridge.listAccounts();
  if (existingAccounts.length === 0 && coreBridge.simulationMode) {
    const now = Date.now();
    coreBridge.seedSimulatedAccount({
      id: 'fx-aurora-01',
      email: 'nordic-edge-01@firefox-relay.org',
      status: 'active',
      priority: 0,
      usedBytes: Math.round(38.4 * GIB),
      limitBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
      resetAt: new Date(now + 9 * 24 * 3600 * 1000).toISOString(),
      exitIp: '185.213.154.72',
      exitCountry: 'SE',
      exitCity: 'Stockholm',
      lastLatencyMs: 11,
      tags: ['Primary', '50GB'],
    });
    coreBridge.seedSimulatedAccount({
      id: 'fx-aurora-02',
      email: 'amsterdam-vault-02@firefox-relay.org',
      status: 'ready',
      priority: 1,
      usedBytes: Math.round(11.2 * GIB),
      limitBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
      resetAt: new Date(now + 18 * 24 * 3600 * 1000).toISOString(),
      exitIp: '193.32.248.66',
      exitCountry: 'NL',
      exitCity: 'Amsterdam',
      lastLatencyMs: 16,
      tags: ['Standby', 'Fastly-H2'],
    });
    coreBridge.seedSimulatedAccount({
      id: 'fx-aurora-03',
      email: 'frankfurt-core-03@firefox-relay.org',
      status: 'ready',
      priority: 2,
      usedBytes: Math.round(2.6 * GIB),
      limitBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
      resetAt: new Date(now + 24 * 24 * 3600 * 1000).toISOString(),
      exitIp: '146.70.116.21',
      exitCountry: 'DE',
      exitCity: 'Frankfurt',
      lastLatencyMs: 19,
      tags: ['Standby'],
    });
    coreBridge.seedSimulatedAccount({
      id: 'fx-aurora-04',
      email: 'zurich-reserve-04@firefox-relay.org',
      status: 'quota_exhausted',
      priority: 3,
      usedBytes: Math.round(47.3 * GIB),
      limitBytes: FIREFOX_DEFAULT_QUOTA_BYTES,
      resetAt: new Date(now + 3 * 24 * 3600 * 1000).toISOString(),
      exitIp: '178.209.52.140',
      exitCountry: 'CH',
      exitCity: 'Zurich',
      lastLatencyMs: 24,
      tags: ['Rotated @ 94.6%'],
    });

    await wiseSwitcher.getMergedAccounts();
  }

  const existingInbounds = await threeXUiBridge.listInbounds();
  if (existingInbounds.length === 0 && threeXUiBridge.simulationMode) {
    await threeXUiBridge.addInbound({
      remark: 'CF-Tunnel · VLESS + XHTTP',
      listen: '127.0.0.1',
      port: 24080,
      protocol: 'vless',
      transport: 'xhttp',
      security: 'none',
      path: '/xhttp-aurora',
      cloudflareExposure: 'tunnel',
      cloudflareHostname: 'edge.foxrouter-stealth.net',
      clients: [
        {
          id: 'a94d1e82-53b0-4f91-9e12-77c0ffee9001',
          email: 'mobile-pro@user.io',
          subId: 'sub-mobile-pro',
          upBytes: Math.round(2.4 * GIB),
          downBytes: Math.round(14.8 * GIB),
          totalBytes: 100 * GIB,
          online: true,
        },
        {
          id: 'b72c4a19-82d1-4a33-8b77-88c0ffee9002',
          email: 'macbook-work@user.io',
          subId: 'sub-macbook-work',
          upBytes: Math.round(1.9 * GIB),
          downBytes: Math.round(9.3 * GIB),
          totalBytes: 150 * GIB,
          online: true,
        },
      ],
    });

    await threeXUiBridge.addInbound({
      remark: 'Direct-Stealth · VLESS + REALITY',
      listen: '0.0.0.0',
      port: 443,
      protocol: 'vless',
      transport: 'tcp',
      security: 'reality',
      sni: 'www.microsoft.com',
      realityDest: 'www.microsoft.com:443',
      realityPublicKey: 'mX9_FirefoxAuroraRealityPubKey_2026_v4xYz',
      realityShortId: 'a1f09c2b',
      clients: [
        {
          id: 'c61e8b40-11f2-4c99-a123-99c0ffee9003',
          email: 'gaming-rig@user.io',
          flow: 'xtls-rprx-vision',
          subId: 'sub-gaming-rig',
          upBytes: Math.round(4.1 * GIB),
          downBytes: Math.round(21.5 * GIB),
          totalBytes: 250 * GIB,
          online: true,
        },
      ],
    });

    await threeXUiBridge.addInbound({
      remark: 'CF-Tunnel · Trojan + gRPC',
      listen: '127.0.0.1',
      port: 24081,
      protocol: 'trojan',
      transport: 'grpc',
      security: 'none',
      serviceName: 'trojan-grpc-stream',
      cloudflareExposure: 'tunnel',
      cloudflareHostname: 'grpc.foxrouter-stealth.net',
      clients: [
        {
          id: 'trojan-secret-pass-2026',
          secret: 'trojan-secret-pass-2026',
          email: 'router-openwrt@user.io',
          subId: 'sub-openwrt',
          upBytes: Math.round(1.1 * GIB),
          downBytes: Math.round(6.7 * GIB),
          totalBytes: 0,
          online: false,
        },
      ],
    });

    await cfTunnelSupervisor.configureAndSync({
      mode: 'tunnel',
      rootDomain: 'foxrouter-stealth.net',
      tunnelName: 'ubuntu-vps-zero-port-tunnel',
      apiToken: 'cf_demo_token_active_1234567890',
      accountId: 'cf-acc-demo-88',
      zoneId: 'cf-zone-demo-99',
      panelHostname: 'panel.foxrouter-stealth.net',
      subHostname: 'sub.foxrouter-stealth.net',
      cleanIps: ['104.16.132.229', '172.67.74.226'],
    });
    await cfTunnelSupervisor.verifyVpsIpStealth('198.51.100.77');

    // Backfill 24 hours of realistic 5m/1h traffic rollup curves + a switch event
    const nowMs = Date.now();
    for (let h = 24; h >= 1; h--) {
      const pointTime = new Date(nowMs - h * 3600 * 1000);
      const wave = 0.55 + 0.45 * Math.sin((24 - h) * 0.45);
      const down = Math.round((850_000_000 + wave * 1_400_000_000));
      const up = Math.round(down * 0.22);
      telemetry.recordRollupDelta({
        now: pointTime,
        firefoxUpDelta: up,
        firefoxDownDelta: down,
        v2rayUpDelta: Math.round(up * 1.03),
        v2rayDownDelta: Math.round(down * 1.03),
        activeStreams: Math.round(8 + wave * 18),
      });
    }
  }

  // Smooth periodic live traffic wave in demo mode so SVG packet particles & live charts breathe!
  let tick = 0;
  const waveTimer = setInterval(() => {
    tick++;
    const wave = 0.5 + 0.5 * Math.sin(tick * 0.35);
    const upDelta = Math.round(1_200_000 + wave * 3_400_000); // ~0.6 - 2.3 MB/s
    const downDelta = Math.round(5_800_000 + wave * 14_500_000); // ~2.9 - 10.1 MB/s
    const streams = Math.round(9 + wave * 14);
    coreBridge.simulateTrafficDelta('pool-default', upDelta, downDelta, streams);
  }, 2000);
  waveTimer.unref();

  return () => clearInterval(waveTimer);
}
