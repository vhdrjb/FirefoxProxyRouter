import { describe, expect, it } from 'vitest';
import {
  PLAIN_VLESS_BLOCKED_MESSAGE,
  classifyVlessHost,
  isPlainVlessBlocked,
  parseVlessShareUri,
} from './vless-share-uri.js';

const clientId = '571f827d-3b59-47ac-b998-5d4a4824cf01';

const pasted =
  `vless://${clientId}@87.107.2.137:24090?type=xhttp&amp;amp;encryption=none&amp;amp;security=none` +
  `&amp;amp;path=%2Fxhttp-stealth&amp;amp;host=[www.microsoft.com](http://www.microsoft.com)&amp;amp;mode=auto` +
  `#VLESS-XHTTP-user-7972%40foxrouter.io`;

describe('VLESS share URI parser', () => {
  it('normalizes the copy artefacts seen in emails/docs and extracts the XHTTP parameters', () => {
    const parsed = parseVlessShareUri(pasted);
    expect(parsed.endpointHost).toBe('87.107.2.137');
    expect(parsed.port).toBe(24090);
    expect(parsed.clientId).toBe(clientId);
    expect(parsed.transport).toBe('xhttp');
    expect(parsed.security).toBe('none');
    expect(parsed.path).toBe('/xhttp-stealth');
    expect(parsed.hostHeader).toBe('www.microsoft.com');
    expect(parsed.clientEmail).toBe('imported-571f827d@foxrouter.local');
    expect(parsed.remark).toBe('VLESS-XHTTP');
    expect(parsed.normalizations.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(parsed.rawStreamSettingsJson)).toEqual({
      network: 'xhttp',
      security: 'none',
      xhttpSettings: { path: '/xhttp-stealth', host: 'www.microsoft.com', mode: 'auto' },
    });
  });

  it('flags plain VLESS to a public IP as blocked by current Xray-core (the exact v2rayNG failure)', () => {
    const parsed = parseVlessShareUri(pasted);
    expect(parsed.warnings).toContain(PLAIN_VLESS_BLOCKED_MESSAGE);
  });

  it('accepts plain VLESS to private/loopback addresses but not CGNAT', () => {
    expect(classifyVlessHost('127.0.0.1')).toBe('loopback');
    expect(classifyVlessHost('10.0.0.5')).toBe('private-ip');
    expect(classifyVlessHost('172.16.3.4')).toBe('private-ip');
    expect(classifyVlessHost('192.168.1.10')).toBe('private-ip');
    expect(classifyVlessHost('fd12:3456::1')).toBe('private-ip');
    expect(classifyVlessHost('100.64.1.2')).toBe('public-ip');
    expect(isPlainVlessBlocked('10.0.0.5', 'none', 'none')).toBe(false);
    expect(isPlainVlessBlocked('87.107.2.137', 'none', 'none')).toBe(true);
    expect(isPlainVlessBlocked('87.107.2.137', 'none', 'mlkem768x25519plus.abc')).toBe(false);
    expect(isPlainVlessBlocked('example.com', 'none', 'none')).toBe(true);
  });

  it('parses a REALITY URI with its client-side parameters', () => {
    const parsed = parseVlessShareUri(
      `vless://${clientId}@87.107.2.137:4433?encryption=none&security=reality&type=tcp&sni=opencode.ai&fp=firefox&pbk=REALITY_PUB_KEY_LEGACY_01&sid=99&spx=%2F&flow=xtls-rprx-vision#reality-link`,
    );
    expect(parsed.security).toBe('reality');
    expect(parsed.sni).toBe('opencode.ai');
    expect(parsed.realityPublicKey).toBe('REALITY_PUB_KEY_LEGACY_01');
    expect(parsed.realityShortId).toBe('99');
    expect(parsed.realitySpiderX).toBe('/');
    expect(parsed.clientFlow).toBe('xtls-rprx-vision');
    expect(parsed.warnings).toHaveLength(0);
    expect(JSON.parse(parsed.rawStreamSettingsJson)).toEqual({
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

  it('rejects REALITY links that are missing the public key', () => {
    expect(() =>
      parseVlessShareUri(`vless://${clientId}@proxy.example.test:443?security=reality&type=tcp&sni=opencode.ai`),
    ).toThrow(/pbk=/);
  });

  it('rejects REALITY over WebSocket (REALITY supports RAW/XHTTP/gRPC only)', () => {
    expect(() =>
      parseVlessShareUri(
        `vless://${clientId}@proxy.example.test:443?security=reality&type=ws&sni=opencode.ai&pbk=abc`,
      ),
    ).toThrow(/REALITY does not run over/);
  });

  it('rejects non-VLESS schemes', () => {
    expect(() => parseVlessShareUri('vmess://YWJj')).toThrow(/Only vless/);
  });
});
