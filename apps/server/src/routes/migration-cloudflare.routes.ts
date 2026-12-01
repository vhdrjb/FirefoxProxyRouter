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

  /**
   * Explains why a domain shows Cloudflare Error 1003 (raw IP / non-proxied DNS record)
   * or 1033 (proxied CNAME to a tunnel with no healthy cloudflared connector) and what
   * action to take, based on the ACTUAL live configuration on this VPS.
   */
  app.get('/api/cloudflare/domain-diagnostics', { preHandler: requireAdmin }, async () => {
    const row = dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();
    const status = await cfTunnelSupervisor.getStatus();
    const readiness = await cfTunnelSupervisor.probeConnector();

    const findings: Array<{
      code: string;
      severity: 'error' | 'warning' | 'info';
      title: string;
      detail: string;
      fix: string;
    }> = [];

    if (!row || row.mode === 'off') {
      findings.push({
        code: 'direct-ip-only',
        severity: 'warning',
        title: 'Cloudflare cloaking is OFF — a domain cannot work through Cloudflare',
        detail:
          'No Cloudflare Tunnel / CDN configuration exists, so any Cloudflare-proxied hostname has no origin to serve traffic.',
        fix: 'Enable Cloudflare Tunnel mode below (recommended) and Save & Sync.',
      });
    }

    if (row?.mode === 'tunnel' && status.tunnelStatus !== 'healthy') {
      findings.push({
        code: '1033',
        severity: 'error',
        title: `Error 1033 — tunnel "${row.tunnelName}" has no healthy cloudflared connector`,
        detail:
          `The DNS CNAME points to <tunnel-id>.cfargotunnel.com but /ready reports ${readiness.readyConnections} edge connection(s), so Cloudflare returns 1033 for the domain.`,
        fix:
          'Click "Start / Restart Tunnel Connector" below. If it stays at 0, start the dedicated container on the VPS: `sudo foxrouter tunnel-start` (or `docker compose --profile tunnel up -d cloudflared`).',
      });
    }

    // Error 502 = a connector is attached but the origin it proxies is unreachable.
    if (row?.mode === 'tunnel' && status.tunnelStatus === 'healthy') {
      findings.push({
        code: '502-origin',
        severity: 'warning',
        title: `Error 502 — verify the origin is reachable on 127.0.0.1:${readiness.originPort}`,
        detail:
          'A 502 means cloudflared connected but could not fetch the origin. Inline tunnel ingress targets the in-container port, so this is usually a reverse proxy/port mismatch or the panel not yet healthy.',
        fix:
          'Run `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:' +
          `${readiness.originPort}/api/health` +
          '` inside the panel container. If you publish the panel on another host port and run cloudflared on the HOST, set FOXROUTER_TUNNEL_ORIGIN_PORT to that published port.',
      });
    }

    if (row?.mode === 'cdn_origin_lock') {
      findings.push({
        code: '1003',
        severity: 'warning',
        title: 'Orange-Cloud CDN mode requires a Cloudflare-proxied origin port',
        detail:
          'Cloudflare proxies only ports 80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096. Pointing the domain at the origin :3000 returns Error 1003 / 522.',
        fix: 'Expose the panel on :8080 (or :443/:80) and keep the orange-cloud A record pointed at the VPS public IP.',
      });
      if (row.panelHostname && !row.zoneId) {
        findings.push({
          code: 'no-zone',
          severity: 'error',
          title: 'No Cloudflare Zone ID — proxied A records cannot be created',
          detail: 'Domain traffic is therefore not routed through Cloudflare and raw-IP requests hit Error 1003.',
          fix: 'Provide a Cloudflare API Token (Zone:Read + DNS:Edit) so the panel can create proxied A records automatically.',
        });
      }
    }

    if (row?.mode === 'tunnel' && status.tunnelStatus === 'healthy') {
      findings.push({
        code: 'ok',
        severity: 'info',
        title: 'Tunnel is healthy — the domain should load correctly',
        detail: `cloudflared is connected (${status.connectedEdgePops.join(', ') || 'edge PoP pending'}) and ingress routes are synced.`,
        fix: 'If you still see 1003, purge the browser DNS cache / Cloudflare cache and verify the record is an orange-cloud CNAME to cfargotunnel.com.',
      });
    }

    return {
      mode: row?.mode ?? 'off',
      tunnelStatus: status.tunnelStatus,
      hostnames: status.routes.map((r) => r.hostname),
      cloudflareProxyPorts: [80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096],
      readiness,
      findings,
    };
  });

  app.get<{ Querystring: { sshPort?: string; reset?: string } }>(
    '/api/cloudflare/firewall-script',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const sshPort = req.query.sshPort ? Number(req.query.sshPort) : 22;
      const script = cfTunnelSupervisor.getOriginFirewallScript(sshPort, req.query.reset === '1');
      return reply
        .header('Content-Type', 'text/x-shellscript; charset=utf-8')
        .send(script);
    },
  );

  /**
   * Panel action for "Tunnel connector offline" (Cloudflare Error 1033): re-attaches the
   * saved tunnel connector and returns live `/ready` readiness plus origin diagnostics.
   */
  app.post('/api/cloudflare/tunnel/restart', { preHandler: requireAdmin }, async () => {
    const { status, readiness } = await cfTunnelSupervisor.restartConnector();
    return {
      ok: status.tunnelStatus === 'healthy',
      status,
      readiness,
    };
  });
}
