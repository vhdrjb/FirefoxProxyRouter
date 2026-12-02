import { describe, expect, it } from 'vitest';
import { V2RayInboundSchema } from '@foxrouter/shared';
import { compileXrayInbounds, compileXrayRuntimeConfig } from './xray-config-compiler.js';
import { engineForProtocol, partitionInboundsByEngine } from './protocol-engines.js';

function inbound(overrides: Record<string, unknown> = {}) {
  return V2RayInboundSchema.parse({
    id: 1,
    remark: 'VLESS reality',
    tag: 'inbound-443',
    port: 443,
    protocol: 'vless',
    clients: [
      {
        id: 'client-uuid',
        inboundId: 1,
        email: 'client@example.test',
        secret: 'client-uuid',
        subId: 'subscription-id',
        flow: 'xtls-rprx-vision',
      },
    ],
    rawSettingsJson: '{"decryption":"none","clients":[]}',
    rawStreamSettingsJson:
      '{"network":"tcp","security":"reality","realitySettings":{"dest":"example.com:443"}}',
    ...overrides,
  });
}

describe('Xray-core config compiler', () => {
  it('generates native VLESS clients and drops 3x-ui-only accounting fields', () => {
    const [compiled] = compileXrayInbounds([inbound()]);
    expect(compiled).toMatchObject({
      tag: 'inbound-443',
      listen: '0.0.0.0',
      port: 443,
      protocol: 'vless',
      settings: {
        decryption: 'none',
        clients: [
          {
            id: 'client-uuid',
            email: 'client@example.test',
            flow: 'xtls-rprx-vision',
            level: 0,
          },
        ],
      },
      streamSettings: {
        security: 'reality',
        realitySettings: { dest: 'example.com:443' },
      },
    });
    const json = JSON.stringify(compiled);
    expect(json).not.toContain('subscription-id');
    expect(json).not.toContain('totalBytes');
  });

  it('uses Xray protocol-native Trojan users and Shadowsocks users fields', () => {
    const trojan = inbound({ protocol: 'trojan', tag: 'trojan-443' });
    expect(compileXrayInbounds([trojan])[0]).toMatchObject({
      protocol: 'trojan',
      settings: { users: [{ password: 'client-uuid', email: 'client@example.test', level: 0 }] },
    });
    const shadowsocks = inbound({ protocol: 'shadowsocks', tag: 'ss-443' });
    expect(compileXrayInbounds([shadowsocks])[0]).toMatchObject({
      protocol: 'shadowsocks',
      settings: {
        method: 'aes-256-gcm',
        network: 'tcp,udp',
        users: [{ password: 'client-uuid', method: 'aes-256-gcm' }],
      },
    });
  });

  it('enforces client quota and expiry and adds a loopback-only stats API inbound', () => {
    const atQuota = inbound({
      totalBytes: 100,
      clients: [{
        id: 'quota-client', inboundId: 1, email: 'quota@example.test', secret: 'secret',
        subId: 'quota-sub', totalBytes: 100, upBytes: 40, downBytes: 60,
      }],
    });
    const compiledQuota = compileXrayInbounds([atQuota])[0];
    expect((compiledQuota?.settings as { clients: unknown[] }).clients).toHaveLength(0);

    const expired = inbound({ expiryTime: Date.now() - 1 });
    expect(compileXrayInbounds([expired])).toHaveLength(0);

    const runtimeConfig = compileXrayRuntimeConfig({
      api: { tag: 'api', services: ['StatsService'] },
      routing: { domainStrategy: 'IPIfNonMatch', rules: [] },
      outbounds: [],
      log: { loglevel: 'warning' },
      stats: {},
      policy: { levels: {}, system: {} },
    } as never, [inbound()]);
    expect(runtimeConfig.inbounds.at(-1)).toMatchObject({
      tag: 'api', listen: '127.0.0.1', port: 10085, protocol: 'dokodemo-door',
    });
  });

  it('omits disabled inbounds and disabled clients', () => {
    const disabledInbound = inbound({ id: 2, enable: false, tag: 'disabled' });
    const inboundWithDisabledClient = inbound({
      clients: [
        {
          id: 'disabled-id',
          inboundId: 1,
          email: 'disabled@example.test',
          secret: 'disabled-id',
          subId: 'disabled-sub',
          enable: false,
        },
      ],
    });
    expect(compileXrayInbounds([disabledInbound, inboundWithDisabledClient])).toHaveLength(1);
    expect((compileXrayInbounds([inboundWithDisabledClient])[0]?.settings as { clients: unknown[] }).clients)
      .toHaveLength(0);
  });

  it('maps tunnel inbounds to Xray dokodemo-door', () => {
    const tunnel = inbound({
      id: 2,
      protocol: 'tunnel',
      tag: 'tunnel-9000',
      rawSettingsJson: '{"address":"127.0.0.1","port":9000}',
    });
    expect(compileXrayInbounds([tunnel])[0]).toMatchObject({
      protocol: 'dokodemo-door',
      settings: { address: '127.0.0.1', port: 9000, network: 'tcp,udp' },
    });
  });

  it('routes non-Xray protocols to their dedicated engine and refuses to miscompile them', () => {
    const singBoxInbound = inbound({ protocol: 'hysteria' });
    const groups = partitionInboundsByEngine([inbound(), singBoxInbound]);
    expect(engineForProtocol('hysteria')).toBe('sing-box');
    expect(groups.get('xray')).toHaveLength(1);
    expect(groups.get('sing-box')).toHaveLength(1);
    expect(() => compileXrayInbounds([singBoxInbound]))
      .toThrow('Inbound 1 uses hysteria, which is assigned to sing-box');
  });

  it('rejects malformed stored settings with an inbound identifier', () => {
    expect(() => compileXrayInbounds([inbound({ id: 27, rawSettingsJson: '{' })]))
      .toThrow('Inbound 27 settings must be a JSON object');
  });
});
