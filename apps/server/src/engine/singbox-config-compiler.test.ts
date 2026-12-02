import { describe, expect, it } from 'vitest';
import { V2RayInboundSchema } from '@foxrouter/shared';
import type { CompiledXrayTemplate } from './xray-routing-compiler.js';
import { compileSingBoxInbounds, compileSingBoxRuntimeConfig } from './singbox-config-compiler.js';

function inbound(overrides: Record<string, unknown> = {}) {
  return V2RayInboundSchema.parse({
    id: 1,
    remark: 'Hysteria',
    tag: 'hysteria-443',
    port: 443,
    protocol: 'hysteria',
    clients: [
      {
        id: 'client-id',
        inboundId: 1,
        email: 'client@example.test',
        secret: 'long-secret',
        subId: 'sub-id',
      },
    ],
    rawSettingsJson: '{}',
    rawStreamSettingsJson: '{"security":"tls","tlsSettings":{"certificates":[{"certificateFile":"/data/cert.pem","keyFile":"/data/key.pem"}]}}',
    ...overrides,
  });
}

const template = {
  outbounds: [
    {
      tag: 'firefox-pool-default',
      protocol: 'socks',
      settings: { servers: [{ address: '127.0.0.1', port: 10810, users: [{ user: 'fox', pass: 'secret' }] }] },
    },
    { tag: 'direct-vps', protocol: 'freedom', settings: {} },
    { tag: 'block-blackhole', protocol: 'blackhole', settings: {} },
  ],
  routing: {
    domainStrategy: 'IPIfNonMatch',
    rules: [{ type: 'field', inboundTag: ['hysteria-443'], port: '80,443', outboundTag: 'firefox-pool-default' }],
  },
} as CompiledXrayTemplate;

describe('sing-box config compiler', () => {
  it('compiles Hysteria2 users and TLS certificate paths', () => {
    expect(compileSingBoxInbounds([inbound()])[0]).toMatchObject({
      type: 'hysteria2',
      tag: 'hysteria-443',
      listen_port: 443,
      users: [{ name: 'client@example.test', password: 'long-secret' }],
      tls: {
        enabled: true,
        certificate_path: '/data/cert.pem',
        key_path: '/data/key.pem',
      },
    });
  });

  it('routes TUIC users with UUID and password fields', () => {
    const tuic = inbound({ protocol: 'tuic', tag: 'tuic-8443', port: 8443 });
    expect(compileSingBoxInbounds([tuic])[0]).toMatchObject({
      type: 'tuic',
      users: [{ uuid: 'client-id', password: 'long-secret' }],
    });
  });

  it('omits expired sing-box inbounds and clients', () => {
    const expiredClient = inbound({
      clients: [{
        id: 'expired-id', inboundId: 1, email: 'expired@example.test', secret: 'secret',
        subId: 'expired-sub', expiryTime: Date.now() - 1000,
      }],
    });
    expect((compileSingBoxInbounds([expiredClient])[0]!.users as unknown[])).toHaveLength(0);
    expect(compileSingBoxInbounds([inbound({ expiryTime: Date.now() - 1000 })])).toHaveLength(0);
  });

  it('translates the shared Firefox SOCKS egress and routing rules', () => {
    const config = compileSingBoxRuntimeConfig(template, [inbound()]);
    expect(config.outbounds).toContainEqual({
      type: 'socks',
      tag: 'firefox-pool-default',
      server: '127.0.0.1',
      server_port: 10810,
      username: 'fox',
      password: 'secret',
    });
    expect(config.route).toMatchObject({
      rules: [{ inbound: ['hysteria-443'], port: [80, 443], outbound: 'firefox-pool-default' }],
      final: 'firefox-pool-default',
    });
  });
});
