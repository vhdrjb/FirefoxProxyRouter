import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CloudflareModeSchema,
  ExecuteMigrationInputSchema,
} from '@foxrouter/shared';
import { z } from 'zod';
import type { CloudflareApiService } from '../cloudflare/cloudflare-api.service.js';
import type { CloudflareTunnelSupervisor } from '../cloudflare/tunnel-supervisor.js';
import type { DatabaseContext } from '../db/index.js';
import { adminSessions, cloudflareSettings } from '../db/schema.js';
import { InvalidXuiDatabaseError } from '../importer/xui-sqlite-parser.js';
import type {
  UploadedTlsCertificatePair,
  XuiMigrationExecutor,
} from '../importer/migration-executor.js';
import { hashSessionToken } from '../security/vault.js';

const SESSION_COOKIE_NAME = 'foxrouter_session';

export interface MigrationCloudflareRouteDeps {
  dbContext: DatabaseContext;
  migrationExecutor: XuiMigrationExecutor;
  cfApi: CloudflareApiService;
  cfTunnelSupervisor: CloudflareTunnelSupervisor;
}

export async function registerMigrationAndCloudflareRoutes(
  app: FastifyInstance,
  deps: MigrationCloudflareRouteDeps,
): Promise<void> {
  const { dbContext, migrationExecutor, cfApi, cfTunnelSupervisor } = deps;

  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    let rawToken = req.cookies[SESSION_COOKIE_NAME];
    if (!rawToken && req.headers.authorization?.startsWith('Bearer ')) {
      rawToken = req.headers.authorization.slice('Bearer '.length).trim();
    }
    if (!rawToken) {
      return reply.code(401).send({ error: 'Authentication required' });
    }
    const session = dbContext.db
      .select()
      .from(adminSessions)
      .where(eq(adminSessions.sessionTokenHash, hashSessionToken(rawToken)))
      .get();

    if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
      return reply.code(401).send({ error: 'Session expired or invalid' });
    }
  };

  // --- Zero-Reconfig 3x-ui SQLite Migration Endpoints ---
  app.post(
    '/api/migration/preview',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const file = await req.file();
      if (!file) {
        return reply
          .code(400)
          .send({ error: 'Missing x-ui.db file in multipart upload' });
      }
      const buffer = await file.toBuffer();
      try {
        const preview = await migrationExecutor.previewUpload(
          buffer,
          file.filename || 'x-ui.db',
        );
        return preview;
      } catch (err) {
        if (err instanceof InvalidXuiDatabaseError) {
          return reply.code(400).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { previewId: string } }>(
    '/api/migration/preview/:previewId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const preview = migrationExecutor.getCachedPreview(req.params.previewId);
      if (!preview) {
        return reply.code(404).send({ error: 'Migration preview not found or expired' });
      }
      return preview;
    },
  );

  app.post('/api/migration/execute', { preHandler: requireAdmin }, async (req) => {
    const bodySchema = ExecuteMigrationInputSchema.extend({
      uploadedCerts: z
        .array(
          z.object({
            inboundSourceId: z.number().int(),
            certPem: z.string().min(1),
            keyPem: z.string().min(1),
          }),
        )
        .default([]),
    });

    const parsedBody = bodySchema.parse(req.body);
    const cfRow = dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    const result = await migrationExecutor.executeMigration(
      parsedBody,
      parsedBody.uploadedCerts as UploadedTlsCertificatePair[],
      cfRow?.rootDomain ?? '',
    );

    if (parsedBody.autoWrapCompatibleInCloudflareTunnel && cfRow?.mode === 'tunnel') {
      await cfTunnelSupervisor.rebuildAndSyncRoutes();
    }

    return { ok: true, result };
  });

  app.get('/api/migration/history', { preHandler: requireAdmin }, async () => {
    return { runs: migrationExecutor.listMigrationHistory() };
  });

  // --- Cloudflare Tunnel (cloudflared) & CDN Stealth Endpoints ---
  app.get('/api/cloudflare/status', { preHandler: requireAdmin }, async () => {
    return cfTunnelSupervisor.getStatus();
  });

  app.post('/api/cloudflare/verify-token', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ apiToken: z.string().min(1) }).parse(req.body);
    return cfApi.verifyApiToken(body.apiToken);
  });

  app.put('/api/cloudflare/config', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        mode: CloudflareModeSchema,
        rootDomain: z.string().default(''),
        tunnelName: z.string().optional(),
        tunnelToken: z.string().optional(),
        apiToken: z.string().optional(),
        accountId: z.string().optional(),
        zoneId: z.string().optional(),
        panelHostname: z.string().optional(),
        subHostname: z.string().optional(),
        cleanIps: z.array(z.string()).optional(),
        authenticatedOriginPulls: z.boolean().optional(),
      })
      .parse(req.body);

    const status = await cfTunnelSupervisor.configureAndSync(body);
    return {
      ok: true,
      status,
      tunnelToken: cfTunnelSupervisor.getDecryptedTunnelToken(),
    };
  });

  app.post('/api/cloudflare/routes/sync', { preHandler: requireAdmin }, async () => {
    const routes = await cfTunnelSupervisor.rebuildAndSyncRoutes();
    return { ok: true, routes };
  });

  app.post('/api/cloudflare/stealth-check', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({ vpsPublicIp: z.string().optional() })
      .parse(req.body ?? {});
    return cfTunnelSupervisor.verifyVpsIpStealth(body.vpsPublicIp);
  });

  app.get<{ Querystring: { sshPort?: string } }>(
    '/api/cloudflare/firewall-script',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const sshPort = req.query.sshPort ? Number(req.query.sshPort) : 22;
      const script = cfTunnelSupervisor.getOriginFirewallScript(sshPort);
      return reply
        .header('Content-Type', 'text/x-shellscript; charset=utf-8')
        .send(script);
    },
  );
}
