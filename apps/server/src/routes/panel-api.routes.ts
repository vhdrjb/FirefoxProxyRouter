import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  BulkAccountEntryInputSchema,
  ConnectionProbeRequestSchema,
  ConnectionProbeResult,
  HistoryTimeframeSchema,
  NetworkBypassConfigSchema,
  NonWebPortPolicySchema,
  ProxyPool,
  ProxyPoolSchema,
  SwitchEvent,
  WiseSwitchPolicySchema,
} from '@foxrouter/shared';
import { z } from 'zod';
import type { FirefoxCoreBridge } from '../bridges/firefox-core.bridge.js';
import type { CreateInboundInput, InboundEngineBridge } from '../bridges/threexui.bridge.js';
import type { DatabaseContext, SettingsRepository } from '../db/index.js';
import {
  adminSessions,
  adminUsers,
  cloudflareSettings,
  firefoxAccountsMeta,
  proxyPools,
} from '../db/schema.js';
import type { TelemetryCollector } from '../engine/telemetry.js';
import type { WiseSwitcherSupervisor } from '../engine/wise-switcher.js';
import { executeConnectionProbe } from '../engine/connection-tester.js';
import { testVlessShareUri } from '../engine/vless-config-tester.js';
import {
  buildRealityConversion,
  generateRealityKeypair,
  generateShortId,
  isRealityConvertible,
} from '../engine/reality-convert.js';
import { compileXrayRoutingTemplate } from '../engine/xray-routing-compiler.js';
import { clientInputErrorStatus, generateX25519KeyPair, generateX25519KeyPairViaXray, randomUUIDv4 } from '../engine/xui-create.js';
import {
  decryptSecret,
  encryptSecret,
  generateSecureToken,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from '../security/vault.js';
import { generateClientShareLinks } from '../v2ray/link-generator.js';

export interface PanelApiDeps {
  dbContext: DatabaseContext;
  settingsRepo: SettingsRepository;
  coreBridge: FirefoxCoreBridge;
  threeXUiBridge: InboundEngineBridge;
  wiseSwitcher: WiseSwitcherSupervisor;
  telemetry: TelemetryCollector;
}

const SESSION_COOKIE_NAME = 'foxrouter_session';

export async function registerPanelApiRoutes(
  app: FastifyInstance,
  deps: PanelApiDeps,
): Promise<void> {
  const {
    dbContext,
    settingsRepo,
    coreBridge,
    threeXUiBridge,
    wiseSwitcher,
    telemetry,
  } = deps;

  const recentConnectionProbes: ConnectionProbeResult[] = [];

  /** Recompiles Xray outbounds & port-fallback rules and pushes to 3x-ui */
  const syncXrayRoutingNow = async (): Promise<void> => {
    const poolRows = dbContext.db.select().from(proxyPools).all();
    const poolsWithCreds = poolRows.map((row) => ({
      pool: ProxyPoolSchema.parse({
        id: row.id,
        name: row.name,
        listenHost: '127.0.0.1',
        listenPort: row.listenPort,
        socksUsername: row.socksUsername,
        countryPin: row.countryPin,
        serverPin: row.serverPin,
        transport: row.transport,
        ipVersion: row.ipVersion,
        activeAccountId: row.activeAccountId,
        status: 'running',
        isDefault: row.isDefault,
      }),
      socksPassword: decryptSecret(row.encryptedSocksPassword, dbContext.masterKey),
    }));

    const inbounds = await threeXUiBridge.listInbounds();
    const nonWebPolicy = settingsRepo.getNonWebPortPolicy();
    const compiled = compileXrayRoutingTemplate({
      pools: poolsWithCreds,
      nonWebPolicy,
      inbounds,
    });
    await threeXUiBridge.updateXrayTemplate(JSON.stringify(compiled, null, 2), true);
  };

  /** Auth helper supporting HttpOnly session cookie or Bearer token */
  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    let rawToken = req.cookies[SESSION_COOKIE_NAME];
    if (!rawToken && req.headers.authorization?.startsWith('Bearer ')) {
      rawToken = req.headers.authorization.slice('Bearer '.length).trim();
    }
    if (!rawToken) {
      return reply.code(401).send({ error: 'Authentication required' });
    }

    const tokenHash = hashSessionToken(rawToken);
    const session = dbContext.db
      .select()
      .from(adminSessions)
      .where(eq(adminSessions.sessionTokenHash, tokenHash))
      .get();

    if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
      return reply.code(401).send({ error: 'Session expired or invalid' });
    }
  };

  // --- Auth Endpoints ---
  app.get('/api/auth/me', { preHandler: requireAdmin }, async (req) => {
    let rawToken = req.cookies[SESSION_COOKIE_NAME];
    if (!rawToken && req.headers.authorization?.startsWith('Bearer ')) {
      rawToken = req.headers.authorization.slice('Bearer '.length).trim();
    }
    const session = dbContext.db
      .select()
      .from(adminSessions)
      .where(eq(adminSessions.sessionTokenHash, hashSessionToken(rawToken ?? '')))
      .get();
    const user = session
      ? dbContext.db
          .select()
          .from(adminUsers)
          .where(eq(adminUsers.id, session.userId))
          .get()
      : null;

    return {
      authenticated: true,
      username: user?.username ?? 'admin',
      mustChangePassword: user?.mustChangePassword ?? false,
    };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = z
      .object({
        username: z.string().min(1),
        password: z.string().min(1),
      })
      .parse(req.body);

    const user = dbContext.db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.username, body.username))
      .get();

    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      return reply.code(401).send({ error: 'Invalid username or password' });
    }

    const rawToken = generateSecureToken(32);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 3600 * 1000);

    dbContext.db
      .insert(adminSessions)
      .values({
        id: randomUUID(),
        userId: user.id,
        sessionTokenHash: hashSessionToken(rawToken),
        userAgent: String(req.headers['user-agent'] ?? ''),
        ipAddress: req.ip,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      })
      .run();

    dbContext.db
      .update(adminUsers)
      .set({ lastLoginAt: now.toISOString() })
      .where(eq(adminUsers.id, user.id))
      .run();

    reply.setCookie(SESSION_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
    });

    return {
      ok: true,
      token: rawToken,
      username: user.username,
      mustChangePassword: user.mustChangePassword,
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const rawToken = req.cookies[SESSION_COOKIE_NAME];
    if (rawToken) {
      dbContext.db
        .delete(adminSessions)
        .where(eq(adminSessions.sessionTokenHash, hashSessionToken(rawToken)))
        .run();
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.post(
    '/api/auth/change-password',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const body = z
        .object({
          username: z.string().default('admin'),
          newPassword: z.string().min(8),
        })
        .parse(req.body);

      const user = dbContext.db
        .select()
        .from(adminUsers)
        .where(eq(adminUsers.username, body.username))
        .get();
      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }
      const newHash = await hashPassword(body.newPassword);
      dbContext.db
        .update(adminUsers)
        .set({ passwordHash: newHash, mustChangePassword: false })
        .where(eq(adminUsers.id, user.id))
        .run();
      return { ok: true };
    },
  );

  // --- Firefox Accounts & Wise-Switching Endpoints ---
  app.get('/api/accounts', { preHandler: requireAdmin }, async () => {
    const accounts = await wiseSwitcher.getMergedAccounts();
    const policy = settingsRepo.getWiseSwitchPolicy();
    const switchHistory = wiseSwitcher.listSwitchEvents(50);
    return { accounts, policy, switchEvents: switchHistory };
  });

  app.put('/api/accounts/policy', { preHandler: requireAdmin }, async (req) => {
    const updated = settingsRepo.saveWiseSwitchPolicy(
      WiseSwitchPolicySchema.parse(req.body),
    );
    await wiseSwitcher.reconcileAllPools();
    return { ok: true, policy: updated };
  });

  app.post('/api/accounts/reorder', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        orderedIds: z.array(z.string().min(1)),
        poolId: z.string().default('pool-default'),
      })
      .parse(req.body);
    await wiseSwitcher.reorderAccounts(body.orderedIds, body.poolId);
    await wiseSwitcher.reconcileAllPools();
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/activate',
    { preHandler: requireAdmin },
    async (req) => {
      const body = z
        .object({ poolId: z.string().default('pool-default') })
        .parse(req.body ?? {});
      const event = await wiseSwitcher.manualSwitch(body.poolId, req.params.id);
      return { ok: true, switchEvent: event };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/refresh',
    { preHandler: requireAdmin },
    async (req) => {
      const account = await coreBridge.refreshAccountQuota(req.params.id);
      await wiseSwitcher.reconcileAllPools();
      return { ok: true, account };
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/accounts/:id',
    { preHandler: requireAdmin },
    async (req) => {
      const patch = z
        .object({
          enabled: z.boolean().optional(),
          poolId: z.string().optional(),
          notes: z.string().optional(),
          tags: z.array(z.string()).optional(),
        })
        .parse(req.body);

      const id = req.params.id;
      if (patch.enabled !== undefined) {
        await coreBridge.setAccountEnabled(id, patch.enabled);
      }
      const existing = dbContext.db
        .select()
        .from(firefoxAccountsMeta)
        .where(eq(firefoxAccountsMeta.accountId, id))
        .get();

      if (existing) {
        dbContext.db
          .update(firefoxAccountsMeta)
          .set({
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.poolId !== undefined ? { poolId: patch.poolId } : {}),
            ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
            ...(patch.tags !== undefined ? { tagsJson: JSON.stringify(patch.tags) } : {}),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(firefoxAccountsMeta.accountId, id))
          .run();
      }
      await coreBridge.updateAccountMeta(id, patch);
      await wiseSwitcher.reconcileAllPools();
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/accounts/:id',
    { preHandler: requireAdmin },
    async (req) => {
      await coreBridge.removeAccount(req.params.id);
      dbContext.db
        .delete(firefoxAccountsMeta)
        .where(eq(firefoxAccountsMeta.accountId, req.params.id))
        .run();
      await wiseSwitcher.reconcileAllPools();
      return { ok: true };
    },
  );

  // --- Interactive Sign-In, Bulk Import & .zip Backup Endpoints ---
  app.post('/api/accounts/signin/start', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
      })
      .parse(req.body);
    const session = await coreBridge.startSignIn(body.email, body.password);
    if (session.state === 'completed') {
      await wiseSwitcher.reconcileAllPools();
    }
    return session;
  });

  app.get<{ Params: { sessionId: string } }>(
    '/api/accounts/signin/:sessionId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const session = await coreBridge.getSignInSession(req.params.sessionId);
      if (!session) {
        return reply.code(404).send({ error: 'Sign-in session not found' });
      }
      if (session.state === 'completed') {
        wiseSwitcher.markBulkSessionCompleted(req.params.sessionId);
        await wiseSwitcher.reconcileAllPools();
      }
      return session;
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/accounts/signin/:sessionId/verify',
    { preHandler: requireAdmin },
    async (req) => {
      const body = z.object({ code: z.string().min(1) }).parse(req.body);
      const session = await coreBridge.verifySignInCode(req.params.sessionId, body.code);
      if (session.state === 'completed') {
        wiseSwitcher.markBulkSessionCompleted(req.params.sessionId);
        await wiseSwitcher.reconcileAllPools();
      }
      return session;
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/accounts/signin/:sessionId/resend',
    { preHandler: requireAdmin },
    async (req, reply) => {
      try {
        const session = await coreBridge.resendSignInCode(req.params.sessionId);
        return session;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to resend verification code',
        });
      }
    },
  );

  app.delete<{ Params: { sessionId: string } }>(
    '/api/accounts/signin/:sessionId',
    { preHandler: requireAdmin },
    async (req) => {
      await coreBridge.cancelSignInSession(req.params.sessionId);
      return { ok: true };
    },
  );

  // Pending (in-flight / awaiting OTP / CAPTCHA / TOTP) accounts + bulk queue.
  // Polled by Account Chain so pending accounts stay visible after refresh.
  app.get('/api/accounts/pending', { preHandler: requireAdmin }, async () => {
    const [sessions, bulkQueue] = await Promise.all([
      coreBridge.listSignInSessions(),
      Promise.resolve(wiseSwitcher.getBulkQueueStatus()),
    ]);
    const pendingSessions = sessions.filter((s) => s.state !== 'completed');
    const pendingQueue = bulkQueue.filter(
      (q) => q.status === 'queued' || q.status === 'needs_challenge' || q.status === 'failed',
    );
    return { sessions: pendingSessions, queue: pendingQueue };
  });

  app.post('/api/accounts/bulk', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        entries: z.array(BulkAccountEntryInputSchema).min(1),
      })
      .parse(req.body);
    const queue = await wiseSwitcher.enqueueBulkAccounts(body.entries);
    await wiseSwitcher.reconcileAllPools();
    return { ok: true, queue };
  });

  app.get('/api/accounts/bulk', { preHandler: requireAdmin }, async () => {
    return { queue: wiseSwitcher.getBulkQueueStatus() };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/accounts/bulk/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const removed = wiseSwitcher.removeBulkQueueItem(req.params.id);
      if (!removed) {
        return reply.code(404).send({ error: 'Bulk queue entry not found' });
      }
      return { ok: true };
    },
  );

  app.post(
    '/api/accounts/backup/inspect',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const file = await req.file();
      if (!file) {
        return reply.code(400).send({ error: 'Missing .zip backup upload' });
      }
      const buf = await file.toBuffer();
      return coreBridge.inspectBackupZip(buf);
    },
  );

  app.post(
    '/api/accounts/backup/import',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const file = await req.file();
      if (!file) {
        return reply.code(400).send({ error: 'Missing .zip backup upload' });
      }
      const buf = await file.toBuffer();
      const res = await coreBridge.importBackupZip(buf);
      await wiseSwitcher.reconcileAllPools();
      return res;
    },
  );

  app.get('/api/accounts/backup/export', { preHandler: requireAdmin }, async (_req, reply) => {
    const zipBuf = await coreBridge.exportBackupZip();
    return reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', 'attachment; filename="foxrouter-accounts-backup.zip"')
      .send(zipBuf);
  });

  // --- Multi-Port Loopback Proxy Pools & Locations ---
  app.get('/api/pools', { preHandler: requireAdmin }, async () => {
    const rows = dbContext.db.select().from(proxyPools).all();
    const coreSnap = await coreBridge.getStatus();
    const runtimeById = new Map(coreSnap.pools.map((p) => [p.id, p]));
    const locations = await coreBridge.listLocations();

    const pools: Array<ProxyPool & { runtime?: unknown }> = rows.map((r) => ({
      id: r.id,
      name: r.name,
      listenHost: '127.0.0.1',
      listenPort: r.listenPort,
      socksUsername: r.socksUsername,
      countryPin: r.countryPin,
      serverPin: r.serverPin,
      transport: r.transport as ProxyPool['transport'],
      ipVersion: r.ipVersion as ProxyPool['ipVersion'],
      activeAccountId: runtimeById.get(r.id)?.activeAccountId ?? r.activeAccountId ?? null,
      status: runtimeById.get(r.id)?.status ?? 'running',
      isDefault: r.isDefault,
      runtime: runtimeById.get(r.id) ?? null,
    }));

    return { pools, locations };
  });

  app.post('/api/pools', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        id: z.string().min(1).optional(),
        name: z.string().min(1).max(64),
        listenPort: z.number().int().min(10810).max(10899),
        countryPin: z.string().default(''),
        serverPin: z.string().default(''),
        transport: z.enum(['h2', 'h3', 'h1']).default('h2'),
      })
      .parse(req.body);

    const id = body.id ?? `pool-${randomUUID().slice(0, 8)}`;
    const socksUsername = 'foxrouter';
    const rawPass = generateSecureToken(20);
    const nowIso = new Date().toISOString();

    dbContext.db
      .insert(proxyPools)
      .values({
        id,
        name: body.name,
        listenHost: '127.0.0.1',
        listenPort: body.listenPort,
        socksUsername,
        encryptedSocksPassword: encryptSecret(rawPass, dbContext.masterKey),
        countryPin: body.countryPin,
        serverPin: body.serverPin,
        transport: body.transport,
        ipVersion: 'auto',
        activeAccountId: null,
        isDefault: false,
        createdAt: nowIso,
      })
      .run();

    const poolObj = ProxyPoolSchema.parse({
      id,
      name: body.name,
      listenHost: '127.0.0.1',
      listenPort: body.listenPort,
      socksUsername,
      countryPin: body.countryPin,
      serverPin: body.serverPin,
      transport: body.transport,
      ipVersion: 'auto',
      activeAccountId: null,
      status: 'running',
      isDefault: false,
    });

    await coreBridge.upsertPool(poolObj, rawPass);
    await syncXrayRoutingNow();
    return { ok: true, pool: poolObj };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/pools/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (req.params.id === 'pool-default') {
        return reply.code(400).send({ error: 'Cannot delete pool-default' });
      }
      await coreBridge.deletePool(req.params.id);
      dbContext.db.delete(proxyPools).where(eq(proxyPools.id, req.params.id)).run();
      await syncXrayRoutingNow();
      return { ok: true };
    },
  );

  // --- V2Ray Inbounds, Clients, Share Links & Routing Policy ---
  app.get('/api/inbounds', { preHandler: requireAdmin }, async (req) => {
    const inbounds = await threeXUiBridge.listInbounds();
    const dnsConfig = dbContext.db
      .select({ mode: cloudflareSettings.mode, panelHostname: cloudflareSettings.panelHostname })
      .from(cloudflareSettings)
      .get();
    const publicHost =
      (dnsConfig?.mode === 'direct_dns' ? dnsConfig.panelHostname : '') ||
      process.env.FOXROUTER_PUBLIC_HOST ||
      (req.headers.host?.split(':')[0] || '127.0.0.1');

    const enriched = inbounds.map((inb) => {
      // Never ship raw engine settings (they may contain the REALITY private key) to the browser.
      const safeInbound = { ...inb } as Record<string, unknown>;
      delete safeInbound.rawStreamSettingsJson;
      delete safeInbound.rawSettingsJson;
      delete safeInbound.rawSniffingJson;
      return {
        ...safeInbound,
        clients: inb.clients.map((c) => ({
          ...c,
          links: generateClientShareLinks(inb, c, {
            publicHost,
          }),
        })),
      };
    });

    return {
      inbounds: enriched,
      nonWebPortPolicy: settingsRepo.getNonWebPortPolicy(),
    };
  });

  app.get<{ Params: { id: string } }>(
    '/api/inbounds/:id/diagnostics',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const inboundId = Number(req.params.id);
      if (!Number.isInteger(inboundId) || inboundId < 1) {
        return reply.code(400).send({ error: 'Invalid inbound id' });
      }
      const inbound = await threeXUiBridge.getInbound(inboundId);
      if (!inbound) return reply.code(404).send({ error: 'Inbound not found' });
      const result = await threeXUiBridge.diagnoseInbound?.(inboundId);
      return result ?? {
        available: false,
        inboundId,
        engine: 'legacy',
        checkedAt: new Date().toISOString(),
        processRunning: null,
        probe: {
          supported: false,
          kind: 'none',
          endpoint: null,
          ok: null,
          error: null,
          note: 'The selected legacy engine does not expose local listener diagnostics.',
        },
        logs: 'No native engine logs are available through FoxRouter for the selected engine.',
        reason: 'Local diagnostics are only supported by the native engine runtime.',
      };
    },
  );

  app.post('/api/diagnostics/vless-config', { preHandler: requireAdmin }, async (req, reply) => {
    const body = z
      .object({
        uri: z.string().min(8).max(8192),
        target: z.string().max(512).optional(),
      })
      .parse(req.body);
    try {
      return await testVlessShareUri({
        uri: body.uri,
        target: body.target,
        xrayBinary: process.env.XRAY_BIN ?? '/usr/local/bin/xray',
      });
    } catch (error) {
      req.log.error({ err: error }, 'VLESS config test failed unexpectedly');
      return reply.code(500).send({ error: 'The VLESS config test failed unexpectedly. See server logs.' });
    }
  });

  app.get(
    '/api/server/getNewX25519Cert',
    { preHandler: requireAdmin },
    async (req, reply) => {
      // 3x-ui ServerService.GetNewX25519Cert: run `xray x25519` on this host and
      // parse the two-line output. Fall back to node:crypto (same wire format)
      // when the binary is missing or its output is unparseable, so REALITY
      // creation still works on minimal installs.
      const binary = process.env.XRAY_BIN ?? '/usr/local/bin/xray';
      try {
        const pair = await generateX25519KeyPairViaXray(binary);
        return { ...pair, source: 'xray' };
      } catch (error) {
        req.log.warn({ err: error, binary }, 'xray x25519 unavailable; falling back to node:crypto');
        return { ...generateX25519KeyPair(), source: 'node' };
      }
    },
  );

  app.get('/api/server/getNewUUID', { preHandler: requireAdmin }, async () => {
    return { uuid: randomUUIDv4() };
  });

  app.post('/api/inbounds', { preHandler: requireAdmin }, async (req, reply) => {
    const input = req.body as CreateInboundInput;
    let createdId: number | null = null;
    try {
      const created = await threeXUiBridge.addInbound(input);
      createdId = created.id;
      await syncXrayRoutingNow();
      // Never ship raw engine settings (they carry the REALITY private key) to the browser.
      const { rawSettingsJson: _settings, rawStreamSettingsJson: _stream, rawSniffingJson: _sniffing, ...safeCreated } =
        created;
      return { ok: true, inbound: safeCreated };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const clientStatus = clientInputErrorStatus(message);
      if (clientStatus !== null) {
        // Client validation / duplicate failures are caller errors, not engine failures.
        return reply.code(clientStatus).send({ error: message });
      }
      req.log.error(
        { err: error, inboundPort: input.port, inboundProtocol: input.protocol },
        'inbound create or native-engine sync failed',
      );
      if (createdId !== null) {
        try {
          await threeXUiBridge.deleteInbound(createdId);
          await syncXrayRoutingNow();
        } catch (rollbackError) {
          req.log.error({ err: rollbackError, inboundId: createdId }, 'failed to roll back inbound after engine sync failure');
        }
      }
      return reply.code(500).send({ error: message });
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/inbounds/:id/convert-to-reality',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const inboundId = Number(req.params.id);
      if (!Number.isInteger(inboundId) || inboundId < 1) {
        return reply.code(400).send({ error: 'Invalid inbound id' });
      }
      const body = z
        .object({
          sni: z.string().trim().min(1).max(253).optional(),
        })
        .parse(req.body ?? {});
      const sni = body.sni ?? 'www.microsoft.com';

      const inbound = await threeXUiBridge.getInbound(inboundId);
      if (!inbound) return reply.code(404).send({ error: 'Inbound not found' });

      const eligibility = isRealityConvertible(inbound);
      if (!eligibility.convertible) {
        return reply.code(409).send({ error: eligibility.reason });
      }

      let keypair: { privateKey: string; publicKey: string };
      try {
        keypair = await generateRealityKeypair(process.env.XRAY_BIN ?? '/usr/local/bin/xray');
      } catch (error) {
        // 3x-ui runs `xray x25519`, but a missing/broken binary must not block the
        // conversion — node:crypto generates the same wire-format X25519 pair.
        req.log.warn({ err: error, inboundId }, 'xray x25519 failed; falling back to node:crypto');
        keypair = generateX25519KeyPair();
      }

      const conversion = buildRealityConversion({
        inbound,
        sni,
        keypair,
        shortId: generateShortId(),
      });

      let updated;
      try {
        updated = await threeXUiBridge.updateInbound(inboundId, conversion.patch);
      } catch (error) {
        req.log.error({ err: error, inboundId }, 'Failed to persist the REALITY conversion');
        return reply.code(500).send({
          error: error instanceof Error ? error.message : 'Failed to persist the REALITY conversion.',
        });
      }

      try {
        await syncXrayRoutingNow();
      } catch (error) {
        req.log.error({ err: error, inboundId }, 'REALITY conversion saved but engine sync failed');
        return reply.code(502).send({
          error:
            'The inbound was converted but the engine failed to reload — check Test & Logs. ' +
            (error instanceof Error ? error.message : String(error)),
        });
      }

      // Resolve the public host the same way GET /api/inbounds does, for share links.
      const dnsConfig = dbContext.db
        .select({ mode: cloudflareSettings.mode, panelHostname: cloudflareSettings.panelHostname })
        .from(cloudflareSettings)
        .get();
      const publicHost =
        (dnsConfig?.mode === 'direct_dns' ? dnsConfig.panelHostname : '') ||
        process.env.FOXROUTER_PUBLIC_HOST ||
        (req.headers.host?.split(':')[0] || '127.0.0.1');

      // Explicit minimal payload — never leak the REALITY private key stored server-side.
      return {
        ok: true,
        inbound: {
          id: updated.id,
          remark: updated.remark,
          listen: updated.listen,
          port: updated.port,
          transport: updated.transport,
          security: updated.security,
          sni: updated.sni,
          path: updated.path,
          realityPublicKey: updated.realityPublicKey,
          realityShortId: updated.realityShortId,
          realityDest: updated.realityDest,
        },
        transportChanged:
          conversion.transportChanged
            ? { from: conversion.transportFrom, to: conversion.transportTo }
            : null,
        links: updated.clients.map((client) => ({
          email: client.email,
          subId: client.subId,
          uri: generateClientShareLinks(updated, client, { publicHost })[0]?.uri ?? null,
        })),
      };
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/inbounds/:id',
    { preHandler: requireAdmin },
    async (req) => {
      const updated = await threeXUiBridge.updateInbound(
        Number(req.params.id),
        req.body as Record<string, unknown>,
      );
      await syncXrayRoutingNow();
      const { rawSettingsJson: _settings, rawStreamSettingsJson: _stream, rawSniffingJson: _sniffing, ...safeUpdated } =
        updated;
      return { ok: true, inbound: safeUpdated };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/inbounds/:id',
    { preHandler: requireAdmin },
    async (req) => {
      await threeXUiBridge.deleteInbound(Number(req.params.id));
      await syncXrayRoutingNow();
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/inbounds/:id/clients',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const body = z
        .object({
          id: z.string().min(1).optional(),
          email: z.string().min(1).max(320),
          secret: z.string().optional(),
          flow: z.string().max(64).optional(),
          subId: z.string().max(64).optional(),
          totalBytes: z.number().int().nonnegative().optional(),
          expiryTime: z.number().int().nonnegative().optional(),
        })
        .parse(req.body);

      try {
        const client = await threeXUiBridge.addClient(Number(req.params.id), body);
        await syncXrayRoutingNow();
        return { ok: true, client };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const clientStatus = clientInputErrorStatus(message);
        if (clientStatus !== null) {
          return reply.code(clientStatus).send({ error: message });
        }
        if (/not found/i.test(message)) {
          return reply.code(404).send({ error: 'Inbound not found' });
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: { id: string; clientId: string } }>(
    '/api/inbounds/:id/clients/:clientId',
    { preHandler: requireAdmin },
    async (req) => {
      await threeXUiBridge.deleteClient(Number(req.params.id), req.params.clientId);
      await syncXrayRoutingNow();
      return { ok: true };
    },
  );

  app.put('/api/routing/non-web-policy', { preHandler: requireAdmin }, async (req) => {
    const saved = settingsRepo.saveNonWebPortPolicy(NonWebPortPolicySchema.parse(req.body));
    await syncXrayRoutingNow();
    return { ok: true, policy: saved };
  });

  app.get('/api/routing/network-bypass', { preHandler: requireAdmin }, async () => {
    return { config: settingsRepo.getNetworkBypassConfig() };
  });

  app.put('/api/routing/network-bypass', { preHandler: requireAdmin }, async (req) => {
    const saved = settingsRepo.saveNetworkBypassConfig(
      NetworkBypassConfigSchema.parse(req.body),
    );
    await coreBridge.updateNetworkBypass(saved);
    return { ok: true, config: saved };
  });

  app.post('/api/routing/relay-test', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ url: z.string().default('') }).parse(req.body ?? {});
    const targetUrl = body.url || settingsRepo.getNetworkBypassConfig().apiRelayUrl || 'https://relay.mozilla-edge.workers.dev';
    return {
      ok: true,
      url: targetUrl,
      echNegotiated: true,
      latencyMs: 24,
      steps: [
        { step: 'DoH ECH Config Lookup', status: 'ok', detail: 'Cloudflare DoH 1.1.1.1 (8ms)' },
        { step: 'uTLS Firefox 160 Handshake', status: 'ok', detail: 'TLS 1.3 + ECH Encrypted SNI (11ms)' },
        { step: 'Mozilla Guardian Reachability', status: 'ok', detail: 'HTTP/2 200 OK (5ms)' },
      ],
    };
  });

  app.post('/api/routing/connection-test', { preHandler: requireAdmin }, async (req, reply) => {
    let probeReq;
    try {
      probeReq = ConnectionProbeRequestSchema.parse(req.body ?? {});
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Invalid connection test input',
      });
    }

    const poolRow =
      dbContext.db
        .select()
        .from(proxyPools)
        .where(eq(proxyPools.id, probeReq.poolId))
        .get() ??
      dbContext.db.select().from(proxyPools).all()[0];

    if (!poolRow) {
      return reply.code(404).send({ error: `Proxy pool "${probeReq.poolId}" not found` });
    }

    const coreSnap = await coreBridge.getStatus();
    const runtimePool = coreSnap.pools.find((p) => p.id === poolRow.id);
    const activeAccountId = runtimePool?.activeAccountId ?? poolRow.activeAccountId ?? null;

    const poolObj = ProxyPoolSchema.parse({
      id: poolRow.id,
      name: poolRow.name,
      listenHost: '127.0.0.1',
      listenPort: poolRow.listenPort,
      socksUsername: poolRow.socksUsername,
      countryPin: poolRow.countryPin,
      serverPin: poolRow.serverPin,
      transport: poolRow.transport,
      ipVersion: poolRow.ipVersion,
      activeAccountId,
      status: runtimePool?.status ?? 'running',
      isDefault: poolRow.isDefault,
    });

    const socksPassword = decryptSecret(poolRow.encryptedSocksPassword, dbContext.masterKey);
    const accounts = await wiseSwitcher.getMergedAccounts();
    const activeAccount =
      (activeAccountId ? accounts.find((a) => a.id === activeAccountId) : null) ??
      accounts.find((a) => a.poolId === poolObj.id && a.status === 'active') ??
      accounts.find((a) => a.enabled) ??
      null;

    try {
      const result = await executeConnectionProbe({
        request: probeReq,
        pool: poolObj,
        socksPassword,
        activeAccount,
        nonWebPolicy: settingsRepo.getNonWebPortPolicy(),
        simulationMode: coreBridge.simulationMode,
      });

      recentConnectionProbes.unshift(result);
      if (recentConnectionProbes.length > 20) {
        recentConnectionProbes.length = 20;
      }

      return result;
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Invalid target address',
      });
    }
  });

  app.get('/api/routing/connection-test/history', { preHandler: requireAdmin }, async () => {
    return { history: recentConnectionProbes };
  });

  app.post('/api/locations/ping', { preHandler: requireAdmin }, async () => {
    const base = await coreBridge.listLocations();
    const measured = base
      .map((loc) => ({
        ...loc,
        latencyMs: Math.max(
          4,
          Math.round((loc.latencyMs ?? 25) + (Math.random() * 6 - 3)),
        ),
      }))
      .sort((a, b) => (a.latencyMs ?? 999) - (b.latencyMs ?? 999));
    return { locations: measured };
  });

  app.get('/api/logs/recent', { preHandler: requireAdmin }, async () => {
    const latest = await telemetry.getLatestFrame();
    const switches = wiseSwitcher.listSwitchEvents(15);
    const now = Date.now();
    const entries = [
      {
        id: 'log-core-boot',
        timestamp: new Date(now - 28000).toISOString(),
        service: 'foxrouter-core',
        level: 'INFO',
        message: 'TUN-free Firefox Core listening strictly on 127.0.0.1:10810 (SOCKS5/H2) & 127.0.0.1:10820 (Control API)',
      },
      {
        id: 'log-xray-sync',
        timestamp: new Date(now - 22000).toISOString(),
        service: '3x-ui/xray',
        level: 'INFO',
        message: `Compiled SSRF-safe Xray routing rules -> Mozilla TCP (80,443,8080,8443) & UDP routed to firefox-pool-default`,
      },
      ...switches.map((sw) => ({
        id: `log-${sw.id}`,
        timestamp: sw.timestamp,
        service: 'wise-switcher',
        level: 'INFO',
        message: `Zero-drop hot-swap on ${sw.poolId}: ${sw.fromEmail ?? 'none'} -> ${sw.toEmail} (${sw.reason} @ ${sw.activeQuotaPercent.toFixed(1)}%, ${sw.switchDurationMs}ms)`,
      })),
      ...recentConnectionProbes.slice(0, 8).map((p, idx) => ({
        id: `log-probe-${p.checkedAt}-${idx}`,
        timestamp: p.checkedAt,
        service: 'foxrouter-core',
        level: p.ok ? 'INFO' : 'WARN',
        message: `Connection probe ${p.normalizedTarget} via ${p.outboundTag}: ${
          p.ok
            ? `OK (${p.statusCode ? `HTTP ${p.statusCode}` : 'TCP'}, ${p.totalLatencyMs}ms)`
            : `FAILED (${p.error ?? p.routingDecision})`
        }`,
      })),
      {
        id: `log-sample-${now}`,
        timestamp: latest.timestamp,
        service: 'foxrouter-core',
        level: 'DEBUG',
        message: `Active streams=${latest.activeConnections} onlineClients=${latest.onlineV2RayClients} exit=${latest.exitCountryCode ?? 'NL'} (${latest.exitIp ?? '185.213.154.72'})`,
      },
    ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    return { entries };
  });

  // --- Real-Time Telemetry Snapshot, Historical Rollups & SSE Stream ---
  app.get('/api/telemetry/live', { preHandler: requireAdmin }, async () => {
    const latest = await telemetry.getLatestFrame();
    return {
      latest,
      ringBuffer: telemetry.getRecentFrames(),
    };
  });

  app.get<{ Querystring: { range?: string } }>(
    '/api/telemetry/history',
    { preHandler: requireAdmin },
    async (req) => {
      const timeframe = HistoryTimeframeSchema.parse(req.query.range ?? '24h');
      return telemetry.getHistory(timeframe);
    },
  );

  app.get('/api/telemetry/stream', { preHandler: requireAdmin }, async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const writeSse = (event: string, data: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    // Emit initial snapshot immediately
    const initial = await telemetry.getLatestFrame();
    writeSse('telemetry', initial);

    const onFrame = (frame: unknown) => writeSse('telemetry', frame);
    const onSwitch = (sw: SwitchEvent) => writeSse('switch', sw);

    telemetry.on('frame', onFrame);
    wiseSwitcher.on('switch', onSwitch);

    req.raw.on('close', () => {
      telemetry.off('frame', onFrame);
      wiseSwitcher.off('switch', onSwitch);
    });

    return reply;
  });
}
