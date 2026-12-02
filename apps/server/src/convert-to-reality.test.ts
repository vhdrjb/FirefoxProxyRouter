import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from './index.js';

const tempDirs: string[] = [];
const savedXrayBin = process.env.XRAY_BIN;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-convert-reality-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (savedXrayBin === undefined) delete process.env.XRAY_BIN;
  else process.env.XRAY_BIN = savedXrayBin;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFakeXray(dir: string): string {
  const bin = path.join(dir, 'fake-xray.sh');
  fs.writeFileSync(
    bin,
    '#!/bin/sh\nprintf "Private key: PRIVKEY000000000000000000000000000000000000000\nPublic key: PUBKEY0000000000000000000000000000000000000000\n"\n',
    { mode: 0o755 },
  );
  return bin;
}

describe('POST /api/inbounds/:id/convert-to-reality', () => {
  it('converts a plain VLESS WS inbound to XHTTP+REALITY and returns usable client links', async () => {
    const dataDir = makeTempDir();
    process.env.XRAY_BIN = writeFakeXray(dataDir);

    const { app, bootInfo, threeXUiBridge } = await createServer({ dataDir });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = login.json<{ token: string }>();
    const headers = { authorization: `Bearer ${token}` };

    const inbound = await threeXUiBridge.addInbound({
      remark: 'conv-route-test',
      port: 24199,
      protocol: 'vless',
      transport: 'ws',
      security: 'none',
      path: '/ws-edge',
      clients: [{ email: 'conv@example.test' }],
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/inbounds/${inbound.id}/convert-to-reality`,
      headers,
      payload: { sni: 'www.microsoft.com' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      ok: boolean;
      inbound: { transport: string; security: string; sni: string; realityPublicKey: string; port: number };
      transportChanged: { from: string; to: string } | null;
      links: Array<{ email: string; uri: string | null }>;
    }>();
    expect(body.ok).toBe(true);
    expect(body.inbound.security).toBe('reality');
    expect(body.inbound.transport).toBe('xhttp');
    expect(body.inbound.port).toBe(24199);
    expect(body.inbound.sni).toBe('www.microsoft.com');
    expect(body.transportChanged).toEqual({ from: 'ws', to: 'xhttp' });
    expect(body.links[0]?.uri).toContain('security=reality');
    expect(body.links[0]?.uri).toContain('pbk=PUBKEY0000');
    // The private key must never appear anywhere in the HTTP response.
    expect(response.payload).not.toContain('PRIVKEY0000');

    const stored = await threeXUiBridge.getInbound(inbound.id);
    expect(stored?.security).toBe('reality');
    expect(stored?.rawStreamSettingsJson).toContain('"privateKey"');

    // The list endpoint must not expose raw engine settings (they carry the private key).
    const listResponse = await app.inject({ method: 'GET', url: '/api/inbounds', headers });
    expect(listResponse.payload).not.toContain('PRIVKEY0000');
    expect(listResponse.payload).not.toContain('rawStreamSettingsJson');

    // Second conversion attempt is rejected.
    const again = await app.inject({
      method: 'POST',
      url: `/api/inbounds/${inbound.id}/convert-to-reality`,
      headers,
      payload: {},
    });
    expect(again.statusCode).toBe(409);

    await app.close();
  });

  it('rejects REALITY conversion for non-VLESS inbounds', async () => {
    const dataDir = makeTempDir();
    process.env.XRAY_BIN = writeFakeXray(dataDir);

    const { app, bootInfo, threeXUiBridge } = await createServer({ dataDir });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = login.json<{ token: string }>();

    const inbound = await threeXUiBridge.addInbound({
      remark: 'trojan-conv-test',
      port: 24200,
      protocol: 'trojan',
      transport: 'tcp',
      security: 'none',
      clients: [{ email: 'trojan@example.test' }],
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/inbounds/${inbound.id}/convert-to-reality`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(response.statusCode).toBe(409);

    await app.close();
  });
});
