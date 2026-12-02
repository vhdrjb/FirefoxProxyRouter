import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from './index.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-vless-config-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('POST /api/diagnostics/vless-config', () => {
  it('reports the exact client-core failure for a plain VLESS public-IP link without spawning anything', async () => {
    const { app, bootInfo } = await createServer({ dataDir: makeTempDir() });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = login.json<{ token: string }>();

    const response = await app.inject({
      method: 'POST',
      url: '/api/diagnostics/vless-config',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        uri: 'vless://571f827d-3b59-47ac-b998-5d4a4824cf01@87.107.2.137:24090?type=xhttp&encryption=none&security=none&path=%2Fxhttp-stealth&host=www.microsoft.com&mode=auto#test',
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ ok: boolean; parseError: string | null; steps: Array<{ id: string; status: string; detail: string }> }>();
    expect(body.ok).toBe(false);
    expect(body.parseError).toBeNull();
    const core = body.steps.find((step) => step.id === 'client-core-check');
    expect(core?.status).toBe('fail');
    expect(core?.detail).toContain('vless without TLS');
    const e2e = body.steps.find((step) => step.id === 'end-to-end');
    expect(e2e?.status).toBe('skip');

    await app.close();
  });

  it('returns parseError for a malformed link', async () => {
    const { app, bootInfo } = await createServer({ dataDir: makeTempDir() });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = login.json<{ token: string }>();

    const response = await app.inject({
      method: 'POST',
      url: '/api/diagnostics/vless-config',
      headers: { authorization: `Bearer ${token}` },
      payload: { uri: 'not-a-vless-link' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ ok: boolean; parseError: string | null }>();
    expect(body.ok).toBe(false);
    expect(body.parseError).toBeTruthy();

    await app.close();
  });
});
