import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from './index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-inbound-diagnostics-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('inbound diagnostics API', () => {
  it('returns a clear unsupported-runtime result for legacy engine adapters', async () => {
    const { app, bootInfo, threeXUiBridge } = await createServer({ dataDir: makeTempDir() });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = login.json<{ token: string }>();
    const inbound = await threeXUiBridge.addInbound({
      remark: 'Diagnostics test',
      port: 25001,
      protocol: 'vless',
      transport: 'xhttp',
      security: 'none',
      clients: [{ email: 'diagnostics@example.test' }],
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/inbounds/${inbound.id}/diagnostics`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      available: false,
      inboundId: inbound.id,
      engine: 'legacy',
      probe: { supported: false, kind: 'none', ok: null },
    });

    await app.close();
  });
});
