import { describe, expect, it } from 'vitest';
import { V2RayInboundSchema } from '@foxrouter/shared';
import {
  buildRealityConversion,
  isRealityConvertible,
  parseRealityKeygenOutput,
} from './reality-convert.js';

const clientId = '11111111-2222-3333-4444-555555555555';

function inbound(overrides: Partial<Record<string, unknown>>) {
  return V2RayInboundSchema.parse({
    id: 7,
    remark: 'conv-test',
    tag: 'inbound-24199',
    port: 24199,
    protocol: 'vless',
    transport: 'ws',
    security: 'none',
    path: '/ws-edge',
    clients: [{ id: clientId, inboundId: 7, email: 'conv@example.test', secret: clientId, subId: 'subconv' }],
    ...overrides,
  });
}

describe('parseRealityKeygenOutput', () => {
  it('parses current `xray x25519` output', () => {
    const parsed = parseRealityKeygenOutput('Private key: APrivateKeyValue1234567890abcdefghijkl=\nPublic key: APublicKeyValue1234567890abcdefghijkl1=\n');
    expect(parsed.privateKey).toBe('APrivateKeyValue1234567890abcdefghijkl=');
    expect(parsed.publicKey).toBe('APublicKeyValue1234567890abcdefghijkl1=');
  });

  it('parses the Xray-core >= 26 `Password (PublicKey):` output exactly as seen on Xray 26.11.9', () => {
    // Real output captured from the v2rayNG/Xray 26.11.9 keygen (throwaway pair, never deployed).
    const output =
      'PrivateKey: SBwp-SjyIrrluxO-ppgzgVs3uHkpjbIlEPxglCuEin0\n' +
      'Password (PublicKey): z0tBRRhQQj_wcOYB_jvRb1M-p_Hq78Hcjev4atuyPhM\n' +
      'Hash32: sZgDy1gPHMP5E3n76t-G__db1XPN3y9iyvEIXzjuIQU\n';
    const parsed = parseRealityKeygenOutput(output);
    expect(parsed.privateKey).toBe('SBwp-SjyIrrluxO-ppgzgVs3uHkpjbIlEPxglCuEin0');
    expect(parsed.publicKey).toBe('z0tBRRhQQj_wcOYB_jvRb1M-p_Hq78Hcjev4atuyPhM');
  });

  it('parses legacy `PrivateKey:` style output', () => {
    const parsed = parseRealityKeygenOutput('PrivateKey: APrivateKeyValue1234567890abcdefghijkl=\nPublicKey: APublicKeyValue1234567890abcdefghijkl1=\n');
    expect(parsed.privateKey).toContain('APrivateKeyValue');
    expect(parsed.publicKey).toContain('APublicKeyValue');
  });

  it('throws on unrecognized output', () => {
    expect(() => parseRealityKeygenOutput('error: something went wrong')).toThrow(/Could not parse/);
  });
});

describe('isRealityConvertible', () => {
  it('allows vless security=none over TCP, XHTTP, gRPC and WS', () => {
    expect(isRealityConvertible(inbound({ transport: 'ws' })).convertible).toBe(true);
    expect(isRealityConvertible(inbound({ transport: 'xhttp' })).convertible).toBe(true);
    expect(isRealityConvertible(inbound({ transport: 'tcp' })).convertible).toBe(true);
    expect(isRealityConvertible(inbound({ transport: 'grpc' })).convertible).toBe(true);
  });

  it('rejects non-vless, already-secured and UDP transports', () => {
    expect(isRealityConvertible(inbound({ protocol: 'trojan' })).convertible).toBe(false);
    expect(isRealityConvertible(inbound({ security: 'reality' })).convertible).toBe(false);
    expect(isRealityConvertible(inbound({ transport: 'quic' })).convertible).toBe(false);
    expect(isRealityConvertible(inbound({ transport: 'kcp' })).convertible).toBe(false);
  });
});

describe('buildRealityConversion', () => {
  const keypair = { privateKey: 'TEST_PRIV_KEY_00000000000000000000000000000000000000', publicKey: 'TEST_PUB_KEY_0000000000000000000000000000000000000000' };

  it('switches a WS inbound to XHTTP+REALITY and carries the Host header over', () => {
    const ws = inbound({
      transport: 'ws',
      rawStreamSettingsJson: '{"network":"ws","security":"none","wsSettings":{"path":"/ws-edge","headers":{"Host":"www.microsoft.com"}}}',
    });
    const result = buildRealityConversion({ inbound: ws, sni: 'www.microsoft.com', keypair, shortId: 'a1b2c3d4' });
    expect(result.transportFrom).toBe('ws');
    expect(result.transportTo).toBe('xhttp');
    expect(result.transportChanged).toBe(true);
    expect(result.patch.security).toBe('reality');
    expect(result.patch.sni).toBe('www.microsoft.com');
    expect(result.patch.realityDest).toBe('www.microsoft.com:443');
    expect(result.patch.realityPublicKey).toBe(keypair.publicKey);
    expect(result.patch.realityShortId).toBe('a1b2c3d4');
    const stream = JSON.parse(result.patch.rawStreamSettingsJson) as Record<string, Record<string, unknown>> & { realitySettings: Record<string, unknown> };
    expect(stream.network).toBe('xhttp');
    expect(stream.security).toBe('reality');
    expect(stream.xhttpSettings).toEqual({ path: '/ws-edge', host: 'www.microsoft.com', mode: 'auto' });
    expect(stream.realitySettings.dest).toBe('www.microsoft.com:443');
    expect(stream.realitySettings.serverNames).toEqual(['www.microsoft.com']);
    expect(stream.realitySettings.privateKey).toBe(keypair.privateKey);
    expect(stream.realitySettings.shortIds).toEqual(['a1b2c3d4']);
  });

  it('keeps XHTTP and TCP transports', () => {
    const xhttp = inbound({ transport: 'xhttp' });
    expect(buildRealityConversion({ inbound: xhttp, sni: 'opencode.ai', keypair, shortId: 'deadbeef' }).transportTo).toBe('xhttp');
    const tcp = inbound({ transport: 'tcp' });
    const tcpResult = buildRealityConversion({ inbound: tcp, sni: 'opencode.ai', keypair, shortId: 'deadbeef' });
    expect(tcpResult.transportTo).toBe('tcp');
    expect(tcpResult.transportChanged).toBe(false);
  });

  it('rejects an invalid SNI', () => {
    expect(() =>
      buildRealityConversion({ inbound: inbound({ transport: 'tcp' }), sni: 'not a domain!!', keypair, shortId: 'deadbeef' }),
    ).toThrow(/not a valid TLS server name/);
  });
});
