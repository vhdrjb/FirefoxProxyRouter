import { describe, expect, it } from 'vitest';
import { buildTestClientConfig, parseTestTarget } from './vless-config-tester.js';
import { parseVlessShareUri } from '@foxrouter/shared';

const clientId = '571f827d-3b59-47ac-b998-5d4a4824cf01';

describe('buildTestClientConfig', () => {
  it('builds an XHTTP+REALITY outbound identical in shape to the one v2rayNG would use', () => {
    const parsed = parseVlessShareUri(
      `vless://${clientId}@87.107.2.137:4433?encryption=none&security=reality&type=tcp&sni=opencode.ai&fp=firefox&pbk=REALITY_PUB_KEY_LEGACY_01&sid=99&spx=%2F&flow=xtls-rprx-vision#reality`,
    );
    const config = buildTestClientConfig(parsed, 10999) as {
      inbounds: Array<{ port: number; protocol: string }>;
      outbounds: Array<{
        protocol: string;
        settings: { vnext: Array<{ address: string; port: number; users: Array<{ id: string; encryption: string; flow?: string }> }> };
        streamSettings: Record<string, unknown>;
      }>;
    };
    expect(config.inbounds[0]).toMatchObject({ port: 10999, protocol: 'socks' });
    const outbound = config.outbounds[0]!;
    expect(outbound.protocol).toBe('vless');
    expect(outbound.settings.vnext[0]?.address).toBe('127.0.0.1');
    expect(outbound.settings.vnext[0]?.port).toBe(4433);
    expect(outbound.settings.vnext[0]?.users[0]).toEqual({
      id: clientId,
      encryption: 'none',
      flow: 'xtls-rprx-vision',
    });
    expect(outbound.streamSettings).toEqual({
      network: 'tcp',
      security: 'reality',
      realitySettings: {
        serverName: 'opencode.ai',
        fingerprint: 'firefox',
        publicKey: 'REALITY_PUB_KEY_LEGACY_01',
        shortId: '99',
        spiderX: '/',
      },
    });
  });

  it('builds an XHTTP security=none outbound with path, host and mode', () => {
    const parsed = parseVlessShareUri(
      `vless://${clientId}@127.0.0.1:24090?type=xhttp&encryption=none&security=none&path=%2Fxhttp-stealth&host=www.microsoft.com&mode=auto#local`,
    );
    const config = buildTestClientConfig(parsed, 10888) as {
      outbounds: Array<{ streamSettings: Record<string, unknown> }>;
    };
    expect(config.outbounds[0]!.streamSettings).toEqual({
      network: 'xhttp',
      security: 'none',
      xhttpSettings: { path: '/xhttp-stealth', host: 'www.microsoft.com', mode: 'auto' },
    });
  });
});

describe('parseTestTarget', () => {
  it('defaults to api.ipify.org and rejects private targets', () => {
    expect(parseTestTarget(undefined).host).toBe('api.ipify.org');
    expect(() => parseTestTarget('http://127.0.0.1:8080/')).toThrow(/private/);
    expect(() => parseTestTarget('https://10.0.0.4/')).toThrow(/private/);
    expect(() => parseTestTarget('ftp://example.com/')).toThrow(/http/);
  });
});
