import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashSessionToken,
  loadOrCreateMasterKey,
  VaultDecryptionError,
  verifyPassword,
} from './security/vault.js';
import {
  adminUsers,
  bootstrapDefaults,
  cloudflareSettings,
  createDatabaseContext,
  firefoxAccountsMeta,
  proxyPools,
  SettingsRepository,
  switchEvents,
} from './db/index.js';
import { createServer } from './index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-phase1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 1 — Vault & Crypto Security', () => {
  it('generates and persists a 0600 master.key and performs round-trip AES-256-GCM encryption', () => {
    const dataDir = makeTempDir();
    const key1 = loadOrCreateMasterKey(dataDir, '');
    const key2 = loadOrCreateMasterKey(dataDir, '');

    expect(key1.length).toBe(32);
    expect(key1.equals(key2)).toBe(true);

    const keyStat = fs.statSync(path.join(dataDir, 'master.key'));
    expect(keyStat.mode & 0o777).toBe(0o600);

    const secretToken = 'eyJhIjoiY2xvdWRmbGFyZS10dW5uZWwtdG9rZW4tc2VjcmV0In0=';
    const encrypted1 = encryptSecret(secretToken, key1);
    const encrypted2 = encryptSecret(secretToken, key1);

    // Distinct random IV per encryption
    expect(encrypted1).not.toBe(encrypted2);
    expect(encrypted1).not.toContain(secretToken);

    expect(decryptSecret(encrypted1, key1)).toBe(secretToken);
    expect(decryptSecret(encrypted2, key1)).toBe(secretToken);
  });

  it('detects ciphertext tampering or wrong master key via GCM authTag', () => {
    const dataDir = makeTempDir();
    const key = loadOrCreateMasterKey(dataDir, '');
    const wrongKey = Buffer.alloc(32, 7);

    const encrypted = encryptSecret('top-secret-api-token', key);
    expect(() => decryptSecret(encrypted, wrongKey)).toThrow(VaultDecryptionError);

    // Flip the final hex character of ciphertext
    const lastChar = encrypted.at(-1) === 'a' ? 'b' : 'a';
    const tampered = encrypted.slice(0, -1) + lastChar;
    expect(() => decryptSecret(tampered, key)).toThrow(VaultDecryptionError);
  });

  it('hashes and verifies passwords with scrypt and timing-safe checks', async () => {
    const password = 'Correct-Horse-Battery-Staple-99!';
    const hash = await hashPassword(password);

    expect(hash.startsWith('scrypt:v1:')).toBe(true);
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword('Wrong-Password!', hash)).toBe(false);
    expect(hashSessionToken('sess_abc').length).toBe(64);
  });
});

describe('Phase 1 — SQLite WAL Database & Drizzle Repositories', () => {
  it('initializes foxrouter.db in WAL mode, bootstraps encrypted defaults, and performs CRUD', async () => {
    const dataDir = makeTempDir();
    const ctx = createDatabaseContext({ dataDir });

    const journalMode = ctx.sqlite.pragma('journal_mode', { simple: true });
    expect(journalMode).toBe('wal');

    const boot = await bootstrapDefaults(ctx);
    expect(boot.adminUsername).toBe('admin');
    expect(boot.generatedInitialPassword).toBeTruthy();

    // Verify admin password hash works
    const adminRow = ctx.db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.username, 'admin'))
      .get();
    expect(adminRow).toBeDefined();
    expect(
      await verifyPassword(boot.generatedInitialPassword!, adminRow!.passwordHash),
    ).toBe(true);

    // Verify default loopback proxy pool 127.0.0.1:10810 has encrypted SOCKS5 password
    const defaultPool = ctx.db
      .select()
      .from(proxyPools)
      .where(eq(proxyPools.id, 'pool-default'))
      .get();
    expect(defaultPool).toBeDefined();
    expect(defaultPool!.listenHost).toBe('127.0.0.1');
    expect(defaultPool!.listenPort).toBe(10810);
    expect(defaultPool!.encryptedSocksPassword.startsWith('enc:v1:')).toBe(true);
    const decryptedSocksPass = decryptSecret(
      defaultPool!.encryptedSocksPassword,
      ctx.masterKey,
    );
    expect(decryptedSocksPass.length).toBeGreaterThan(10);

    // Verify encrypted Cloudflare token storage (never plaintext on disk)
    const cfApiToken = 'cf_live_token_super_secret_12345';
    ctx.db
      .update(cloudflareSettings)
      .set({
        mode: 'direct_dns',
        rootDomain: 'panel.example.com',
        encryptedApiToken: encryptSecret(cfApiToken, ctx.masterKey),
      })
      .where(eq(cloudflareSettings.id, 1))
      .run();

    const rawDbBytes = fs.readFileSync(ctx.dbFilePath, 'utf8');
    const walPath = `${ctx.dbFilePath}-wal`;
    const rawWalBytes = fs.existsSync(walPath) ? fs.readFileSync(walPath, 'utf8') : '';
    expect(rawDbBytes).not.toContain(cfApiToken);
    expect(rawWalBytes).not.toContain(cfApiToken);

    // Insert Firefox account meta & switch event
    ctx.db
      .insert(firefoxAccountsMeta)
      .values({
        accountId: 'fx-acc-1',
        email: 'chain1@mozilla.example',
        poolId: 'pool-default',
        priority: 0,
        enabled: true,
        updatedAt: new Date().toISOString(),
      })
      .run();

    ctx.db
      .insert(switchEvents)
      .values({
        id: 'sw-1',
        timestamp: new Date().toISOString(),
        poolId: 'pool-default',
        fromAccountId: 'fx-acc-0',
        fromEmail: 'chain0@mozilla.example',
        toAccountId: 'fx-acc-1',
        toEmail: 'chain1@mozilla.example',
        reason: 'threshold_reached',
        activeQuotaPercent: 94.2,
        switchDurationMs: 18.5,
      })
      .run();

    const settingsRepo = new SettingsRepository(ctx);
    settingsRepo.saveWiseSwitchPolicy({
      thresholdPercent: 92,
      strategy: 'earliest_reset',
      balancedRotationGb: 5,
      autoRecoverOnReset: true,
      allowLastAccountTo100Percent: true,
      lowPoolAlertGb: 25,
      cooldownMinutesOnTransientError: 15,
    });
    expect(settingsRepo.getWiseSwitchPolicy().strategy).toBe('earliest_reset');
    expect(settingsRepo.getWiseSwitchPolicy().thresholdPercent).toBe(92);

    ctx.close();
  });

  it('migrates only the old seeded Wise-Switch defaults and preserves later user choices', () => {
    const ctx = createDatabaseContext({ dataDir: makeTempDir() });
    const legacyDefaults = {
      thresholdPercent: 94,
      strategy: 'waterfall',
      balancedRotationGb: 5,
      autoRecoverOnReset: true,
      allowLastAccountTo100Percent: true,
      lowPoolAlertGb: 20,
      cooldownMinutesOnTransientError: 15,
    } as const;
    ctx.sqlite
      .prepare('UPDATE system_settings SET value_json = ? WHERE key = ?')
      .run(JSON.stringify(legacyDefaults), 'wise_switch_policy');

    const settings = new SettingsRepository(ctx);
    expect(settings.getWiseSwitchPolicy().strategy).toBe('capacity_only');
    expect(settings.getWiseSwitchPolicy().thresholdPercent).toBe(100);

    settings.saveWiseSwitchPolicy(legacyDefaults);
    expect(settings.getWiseSwitchPolicy().strategy).toBe('waterfall');
    expect(settings.getWiseSwitchPolicy().thresholdPercent).toBe(94);
    ctx.close();
  });

  it('boots Fastify /api/health cleanly against SQLite context', async () => {
    const dataDir = makeTempDir();
    const { app } = await createServer({ dataDir });

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      wiseSwitchThresholdPercent: number;
      nonWebPortMode: string;
    };
    expect(body.ok).toBe(true);
    expect(body.wiseSwitchThresholdPercent).toBe(100);
    expect(body.nonWebPortMode).toBe('strict_block');

    await app.close();
  });

  it('supports Fastly image CAPTCHA challenge flow (start -> poll captchaImageUrl -> verify / cancel)', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    const startRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/signin/start',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: 'coin+captcha@example.com', password: 'StrongPassword123!' },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json<{
      sessionId: string;
      state: string;
      captchaImageUrl: string | null;
      promptMessage: string | null;
    }>();

    expect(started.state).toBe('captcha');
    expect(started.captchaImageUrl).toContain('data:image/');
    expect(started.promptMessage).toBe('Type the characters in the image.');

    const verifyRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/signin/${started.sessionId}/verify`,
      headers: { authorization: `Bearer ${token}` },
      payload: { code: '8PHSC' },
    });
    expect(verifyRes.statusCode).toBe(200);
    const verified = verifyRes.json<{ state: string; accountId: string | null }>();
    expect(verified.state).toBe('completed');
    expect(verified.accountId).toBeTruthy();

    await app.close();
  });

  it('supports OTP sign-in resend endpoint and upstream SOCKS5 bypass settings', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    const startRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/signin/start',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: 'user+otp@example.com', password: 'StrongPassword123!' },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json<{ sessionId: string; state: string; promptMessage: string | null }>();
    expect(started.state).toBe('email_code');

    const resendRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/signin/${started.sessionId}/resend`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(resendRes.statusCode).toBe(200);
    const resent = resendRes.json<{ state: string; promptMessage: string | null }>();
    expect(resent.state).toBe('email_code');
    expect(resent.promptMessage).toContain('Sent a fresh 6-digit verification code');

    const verifyRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/signin/${started.sessionId}/verify`,
      headers: { authorization: `Bearer ${token}` },
      payload: { code: '123456' },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json<{ state: string }>().state).toBe('completed');

    const bypassRes = await app.inject({
      method: 'PUT',
      url: '/api/routing/network-bypass',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        apiRelayUrl: '',
        apiRelayEnabled: false,
        sharedRelayEnabled: true,
        apiRelayEch: 'on',
        helloSplit: 'auto',
        dohServers: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
        upstreamSocks5: 'socks5://127.0.0.1:40000',
      },
    });
    expect(bypassRes.statusCode).toBe(200);
    expect(bypassRes.json<{ config: { upstreamSocks5: string } }>().config.upstreamSocks5).toBe(
      'socks5://127.0.0.1:40000',
    );

    await app.close();
  });

  it('lists pending sign-in accounts and supports cancelling them from the panel', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    // OTP challenge => must appear as pending after the modal is closed / page refreshed
    const otpRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/signin/start',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: 'pending+otp@example.com', password: 'StrongPassword123!' },
    });
    expect(otpRes.statusCode).toBe(200);
    const otpSession = otpRes.json<{ sessionId: string; state: string }>();
    expect(otpSession.state).toBe('email_code');

    // TOTP challenge
    const totpRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/signin/start',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: 'pending+totp@example.com', password: 'StrongPassword123!' },
    });
    expect(totpRes.statusCode).toBe(200);
    const totpSession = totpRes.json<{ sessionId: string; state: string }>();

    const pendingRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/pending',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pendingRes.statusCode).toBe(200);
    const pending = pendingRes.json<{
      sessions: Array<{ sessionId: string; state: string; email: string }>;
      queue: unknown[];
    }>();
    const pendingIds = pending.sessions.map((s) => s.sessionId);
    expect(pendingIds).toContain(otpSession.sessionId);
    expect(pendingIds).toContain(totpSession.sessionId);
    expect(pending.sessions.every((s) => s.state !== 'completed')).toBe(true);

    // Cancelling a pending session removes it from the list
    const cancelRes = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/signin/${totpSession.sessionId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cancelRes.statusCode).toBe(200);

    const afterCancel = await app.inject({
      method: 'GET',
      url: '/api/accounts/pending',
      headers: { authorization: `Bearer ${token}` },
    });
    const afterIds = afterCancel
      .json<{ sessions: Array<{ sessionId: string }> }>()
      .sessions.map((s) => s.sessionId);
    expect(afterIds).not.toContain(totpSession.sessionId);
    expect(afterIds).toContain(otpSession.sessionId);

    await app.close();
  });

  it('exposes queued bulk onboarding rows on the pending endpoint and allows dismissal', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    const bulkRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/bulk',
      headers: { authorization: `Bearer ${token}` },
      payload: { entries: [{ email: 'bulk+otp@example.com', password: 'StrongPassword123!' }] },
    });
    expect(bulkRes.statusCode).toBe(200);
    const queue = bulkRes.json<{
      queue: Array<{ id: string; status: string; challengeType: string | null }>;
    }>().queue;
    expect(queue.length).toBe(1);

    const pendingRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/pending',
      headers: { authorization: `Bearer ${token}` },
    });
    const pending = pendingRes.json<{
      queue: Array<{ id: string; status: string }>;
    }>();
    const queuedIds = pending.queue.map((q) => q.id);
    if (queue[0]!.status !== 'completed') {
      expect(queuedIds).toContain(queue[0]!.id);
    }

    const dismissRes = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/bulk/${queue[0]!.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(dismissRes.statusCode).toBe(200);

    const after = await app.inject({
      method: 'GET',
      url: '/api/accounts/pending',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.json<{ queue: Array<{ id: string }> }>().queue.map((q) => q.id)).not.toContain(
      queue[0]!.id,
    );

    await app.close();
  });

});
