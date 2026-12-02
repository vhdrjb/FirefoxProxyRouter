import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NativeEngineBridge } from './native-engine.bridge.js';

describe('NativeEngineBridge', () => {
  it('creates and persists native Xray inbounds and clients without a 3x-ui service', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-bridge-'));
    const bridge = new NativeEngineBridge({ dataDir, simulationMode: true });
    const created = await bridge.addInbound({
      remark: 'native reality',
      port: 443,
      protocol: 'vless',
      security: 'reality',
      realityPublicKey: 'test-public-key',
      realityShortId: 'a1b2c3d4',
      clients: [{ email: 'user@example.test', flow: 'xtls-rprx-vision' }],
    });
    expect(created.id).toBe(1);
    expect(created.clients[0]?.id).toBeTruthy();
    expect(created.rawStreamSettingsJson).toContain('realitySettings');

    const restarted = new NativeEngineBridge({ dataDir, simulationMode: true });
    expect(await restarted.listInbounds()).toEqual([created]);
    expect(await restarted.getOnlineClients()).toEqual([]);
  });

  it('persists engine traffic counters and removes clients when their byte quota is reached', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-quota-'));
    let pendingTraffic = [{ email: 'quota@example.test', upBytes: 6, downBytes: 4 }];
    const applied: Array<{ configs: { xray: { inbounds: Array<Record<string, unknown>> } }; restart: boolean }> = [];
    const runtime = {
      apply: async (configs: { xray: { inbounds: Array<Record<string, unknown>> } }, restart: boolean) => {
        applied.push({ configs, restart });
      },
      restart: async () => {},
      stop: async () => {},
      getOnlineClients: async () => ['quota@example.test'],
      getClientTrafficDeltas: async () => {
        const traffic = pendingTraffic;
        pendingTraffic = [];
        return traffic;
      },
    };
    const bridge = new NativeEngineBridge({ dataDir, runtime, simulationMode: false });
    const inbound = await bridge.addInbound({
      remark: 'quota inbound', port: 8443, protocol: 'vless',
      clients: [{ email: 'quota@example.test', totalBytes: 10 }],
    });
    await bridge.updateXrayTemplate(JSON.stringify({
      log: { loglevel: 'warning' }, api: { tag: 'api', services: ['StatsService'] },
      stats: {}, policy: { levels: {}, system: {} }, outbounds: [],
      routing: { domainStrategy: 'IPIfNonMatch', rules: [] },
    }));
    expect((applied[0]!.configs.xray.inbounds[0]!.settings as { clients: unknown[] }).clients).toHaveLength(1);

    await bridge.collectClientTraffic();
    const updated = await bridge.getInbound(inbound.id);
    expect(updated?.clients[0]).toMatchObject({ upBytes: 6, downBytes: 4, online: true });
    expect((applied.at(-1)!.configs.xray.inbounds[0]!.settings as { clients: unknown[] }).clients).toHaveLength(0);
    expect(await bridge.getOnlineClients()).toEqual(['quota@example.test']);
  });

  it('rejects quota-bearing sing-box clients rather than silently disabling quota enforcement', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-singbox-quota-'));
    const bridge = new NativeEngineBridge({ dataDir, simulationMode: true });
    await expect(bridge.addInbound({
      remark: 'Hysteria quota', port: 8443, protocol: 'hysteria',
      clients: [{ email: 'limited@example.test', totalBytes: 1024 }],
    })).rejects.toThrow('does not expose per-user traffic counters');
    expect(await bridge.listInbounds()).toEqual([]);
  });

  it('refuses protocol types whose native runtime is not installed instead of saving unusable inbounds', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-unsupported-'));
    const bridge = new NativeEngineBridge({ dataDir, simulationMode: true });
    await expect(bridge.addInbound({ remark: 'MTProto', port: 443, protocol: 'mtproto' }))
      .rejects.toThrow('Inbound engine mtproxy is not yet installed');
    expect(await bridge.listInbounds()).toEqual([]);
  });
});
