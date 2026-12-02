import { describe, expect, it } from 'vitest';
import {
  clientInputErrorStatus,
  composeInboundTag,
  fillStreamDefaults,
  generateUniqueInboundTag,
  generateX25519KeyPair,
  hasForbiddenClientChar,
  inboundTransportBits,
  normalizeSniffing,
  normalizeStreamNetworkKey,
  parseXrayKeyPairOutput,
  randomLowerAndNum,
  TRANSPORT_TCP,
  TRANSPORT_UDP,
  validateClientEmail,
  validateClientSubId,
} from './xui-create.js';

describe('parseXrayKeyPairOutput (3x-ui parseXrayKeyPairOutput port)', () => {
  it('parses Xray-core >= 26 output with the Hash32 trailer line', () => {
    const parsed = parseXrayKeyPairOutput(
      'PrivateKey: SBwp-SjyIrrluxO-ppgzgVs3uHkpjbIlEPxglCuEin0\n' +
        'Password (PublicKey): z0tBRRhQQj_wcOYB_jvRb1M-p_Hq78Hcjev4atuyPhM\n' +
        'Hash32: sZgDy1gPHMP5E3n76t-G__db1XPN3y9iyvEIXzjuIQU\n',
    );
    expect(parsed.privateKey).toBe('SBwp-SjyIrrluxO-ppgzgVs3uHkpjbIlEPxglCuEin0');
    expect(parsed.publicKey).toBe('z0tBRRhQQj_wcOYB_jvRb1M-p_Hq78Hcjev4atuyPhM');
  });

  it('parses older space-separated labels', () => {
    const parsed = parseXrayKeyPairOutput(
      'Private key: APrivateKeyValue1234567890abcdefghijkl=\nPublic key: APublicKeyValue1234567890abcdefghijkl1=\n',
    );
    expect(parsed.privateKey).toBe('APrivateKeyValue1234567890abcdefghijkl=');
    expect(parsed.publicKey).toBe('APublicKeyValue1234567890abcdefghijkl1=');
  });

  it('throws a descriptive error on single-line or keyless output', () => {
    expect(() => parseXrayKeyPairOutput('x25519: command failed')).toThrow(/Could not parse/);
    expect(() => parseXrayKeyPairOutput('')).toThrow(/Could not parse/);
  });
});

describe('generateX25519KeyPair (node:crypto, xray wire format)', () => {
  it('returns unpadded base64url 32-byte keys that round-trip', () => {
    const pair = generateX25519KeyPair();
    expect(pair.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.privateKey).not.toBe(pair.publicKey);
    const again = generateX25519KeyPair();
    expect(again.publicKey).not.toBe(pair.publicKey);
  });
});

describe('randomLowerAndNum (3x-ui RandomUtil port)', () => {
  it('produces 16 lowercase alphanumeric characters by default', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(randomLowerAndNum()).toMatch(/^[a-z0-9]{16}$/);
    }
  });
});

describe('client validation (client_crud.go port)', () => {
  it('rejects forbidden characters in emails and subIds', () => {
    expect(hasForbiddenClientChar('ok@example.com')).toBe(false);
    expect(hasForbiddenClientChar('bad/slash')).toBe(true);
    expect(hasForbiddenClientChar('bad back slash\\name')).toBe(true);
    expect(hasForbiddenClientChar('bad space')).toBe(true);
    expect(hasForbiddenClientChar('bad\ttab')).toBe(true);
    expect(validateClientEmail('.')).toMatch(/must not be/);
    expect(validateClientEmail('a/b')).toMatch(/invalid character/);
    expect(validateClientEmail('user@example.com')).toBeNull();
    expect(validateClientSubId('sub-id-ok')).toBeNull();
    expect(validateClientSubId('sub/../id')).toMatch(/invalid character/);
  });

  it('maps creation failures to HTTP status codes', () => {
    expect(clientInputErrorStatus('Duplicate email: a@b.c')).toBe(409);
    expect(clientInputErrorStatus('subId already in use: abc')).toBe(409);
    expect(clientInputErrorStatus('client email contains an invalid character: a/b')).toBe(400);
    expect(clientInputErrorStatus('Xray exited with code 1')).toBeNull();
  });
});

describe('inbound tags (port_conflict.go port)', () => {
  it('computes transport bits per protocol and network', () => {
    expect(inboundTransportBits('hysteria', undefined, undefined)).toBe(TRANSPORT_UDP);
    expect(inboundTransportBits('wireguard', undefined, undefined)).toBe(TRANSPORT_UDP);
    expect(inboundTransportBits('mtproto', undefined, undefined)).toBe(TRANSPORT_TCP);
    expect(inboundTransportBits('vless', { network: 'tcp' }, undefined)).toBe(TRANSPORT_TCP);
    expect(inboundTransportBits('vless', { network: 'kcp' }, undefined)).toBe(TRANSPORT_UDP);
    expect(inboundTransportBits('shadowsocks', undefined, { network: 'tcp,udp' })).toBe(
      TRANSPORT_TCP | TRANSPORT_UDP,
    );
  });

  it('composes and dedupes tags like generateInboundTag', () => {
    expect(composeInboundTag(443, TRANSPORT_TCP)).toBe('in-443-tcp');
    expect(composeInboundTag(443, TRANSPORT_TCP | TRANSPORT_UDP)).toBe('in-443-tcpudp');
    const taken = new Set(['in-443-tcp', 'in-443-tcp-2']);
    expect(generateUniqueInboundTag(443, TRANSPORT_TCP, (tag) => taken.has(tag))).toBe(
      'in-443-tcp-3',
    );
  });
});

describe('stream settings assembly (fillStreamDefaults port)', () => {
  it('fills network/security and sub-settings shells without touching existing keys', () => {
    const filled = fillStreamDefaults({ network: 'xhttp', security: 'reality' }) as Record<string, Record<string, unknown>>;
    expect(filled.network).toBe('xhttp');
    expect(filled.xhttpSettings).toEqual({ path: '/', mode: 'auto' });
    expect(filled.realitySettings!.settings).toMatchObject({
      fingerprint: 'chrome',
      spiderX: '/',
    });
    const kept = fillStreamDefaults({
      network: 'xhttp',
      security: 'none',
      xhttpSettings: { path: '/keep-me' },
    }) as Record<string, Record<string, unknown>>;
    expect(kept.xhttpSettings).toEqual({ path: '/keep-me' });
    expect(normalizeSniffing(undefined)).toEqual({ enabled: false });
    expect(normalizeSniffing({ enabled: true, destOverride: ['http'] })).toEqual({
      enabled: true,
      destOverride: ['http'],
    });
  });

  it('rewrites a "method" transport key to "network" (xray precedence)', () => {
    expect(JSON.parse(normalizeStreamNetworkKey(JSON.stringify({ method: 'grpc', security: 'none' })))).toEqual(
      { network: 'grpc', security: 'none' },
    );
    // No method key → byte-identical passthrough.
    const already = '{"network":"tcp"}';
    expect(normalizeStreamNetworkKey(already)).toBe(already);
  });
});
