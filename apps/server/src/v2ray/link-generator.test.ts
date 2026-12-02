import { describe, expect, it } from 'vitest';
import { V2RayInboundSchema, V2RayClientSchema } from '@foxrouter/shared';
import { generateClientShareLinks } from './link-generator.js';

function inbound(protocol: 'http' | 'mixed' | 'shadowsocks') {
  return V2RayInboundSchema.parse({
    id: 1,
    remark: 'native test',
    tag: 'test-443',
    port: 443,
    protocol,
    rawSettingsJson: '{}',
  });
}

const client = V2RayClientSchema.parse({
  id: 'test-id',
  inboundId: 1,
  email: 'test@example.test',
  secret: 'pass:word',
  subId: 'sub-test',
});

describe('native subscription share links', () => {
  it('generates authenticated HTTP and mixed SOCKS links', () => {
    expect(generateClientShareLinks(inbound('http'), client, { publicHost: 'proxy.example.test' })[0]?.uri)
      .toBe('http://test%40example.test:pass%3Aword@proxy.example.test:443#native%20test-test%40example.test');
    expect(generateClientShareLinks(inbound('mixed'), client, { publicHost: 'proxy.example.test' })[0]?.uri)
      .toBe('socks5://test%40example.test:pass%3Aword@proxy.example.test:443#native%20test-test%40example.test');
  });

  it('matches the native Xray default Shadowsocks cipher', () => {
    const [link] = generateClientShareLinks(inbound('shadowsocks'), client, { publicHost: 'proxy.example.test' });
    const encodedCredentials = link!.uri.split('ss://')[1]!.split('@')[0]!;
    expect(Buffer.from(encodedCredentials, 'base64url').toString('utf8')).toBe('aes-256-gcm:pass:word');
  });
});
