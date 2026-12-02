import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CloudflareModeSchema, ExecuteMigrationInputSchema } from '@foxrouter/shared';
import { z } from 'zod';
import type { CloudflareApiService } from '../cloudflare/cloudflare-api.service.js';
import type { CloudflareDnsService } from '../cloudflare/cloudflare-dns.service.js';
import type { DatabaseContext } from '../db/index.js';
import { adminSessions } from '../db/schema.js';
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
  cloudflareDnsService: CloudflareDnsService;
}

export async function registerMigrationAndCloudflareRoutes(
  app: FastifyInstance,
  deps: MigrationCloudflareRouteDeps,
): Promise<void> {
  const { dbContext, migrationExecutor, cfApi, cloudflareDnsService } = deps;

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
    const result = await migrationExecutor.executeMigration(
      parsedBody,
      parsedBody.uploadedCerts as UploadedTlsCertificatePair[],
    );

    return { ok: true, result };
  });

  app.get('/api/migration/history', { preHandler: requireAdmin }, async () => {
    return { runs: migrationExecutor.listMigrationHistory() };
  });

  // --- Direct DNS-only Cloudflare records ---
  app.get('/api/cloudflare/status', { preHandler: requireAdmin }, async () => {
    return cloudflareDnsService.getStatus();
  });

  app.post('/api/cloudflare/verify-token', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ apiToken: z.string().min(1) }).parse(req.body);
    return cfApi.verifyApiToken(body.apiToken);
  });

  app.put('/api/cloudflare/config', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({
      mode: CloudflareModeSchema.default('direct_dns'),
      rootDomain: z.string().default(''),
      apiToken: z.string().optional(),
      zoneId: z.string().optional(),
      panelHostname: z.string().optional(),
      subHostname: z.string().optional(),
    }).parse(req.body);
    const result = await cloudflareDnsService.configureAndSync(body);
    return { ok: true, ...result };
  });

  app.get('/api/cloudflare/domain-diagnostics', { preHandler: requireAdmin }, async () => {
    const status = await cloudflareDnsService.getStatus();
    const upstreamPort = Number(process.env.FOXROUTER_PANEL_PORT ?? process.env.PORT ?? 3000);
    const findings = status.mode === 'off'
      ? [{
          code: 'dns-disabled',
          severity: 'warning' as const,
          title: 'DNS synchronization is disabled',
          detail: 'The VPS public IP is not hidden by a tunnel or proxy. The domain must resolve directly to the VPS.',
          fix: 'Enable direct DNS and save; or manually add a DNS-only A record to the public IPv4 shown below.',
        }]
      : [{
          code: 'dns-only',
          severity: 'info' as const,
          title: 'Direct DNS mode · VPS IP is public',
          detail: status.publicIp
            ? `Create a DNS-only A record for ${status.panelHostname || '(panel hostname not set)'} pointing to ${status.publicIp}. Cloudflare proxy must remain disabled.`
            : 'The VPS public IPv4 could not be detected automatically.',
          fix: status.publicIp
            ? `Open http://${status.panelHostname || 'your-hostname'}/. Nginx on port 80 forwards to the private panel upstream on port ${upstreamPort}. For automatic DNS updates, save a Cloudflare token with Zone:Read and DNS:Edit.`
            : 'Set FOXROUTER_PUBLIC_HOST to the VPS public IPv4, then refresh this page.',
        }];
    return {
      mode: status.mode,
      panelHostname: status.panelHostname,
      publicIp: status.publicIp,
      publicPort: 80,
      upstreamPort,
      dnsOnly: true as const,
      findings,
    };
  });
}
