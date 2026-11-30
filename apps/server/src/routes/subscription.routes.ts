import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ThreeXUiBridge } from '../bridges/threexui.bridge.js';
import type { DatabaseContext } from '../db/index.js';
import { cloudflareSettings, systemSettings } from '../db/schema.js';
import {
  buildSubscriptionUserinfoHeader,
  generateClashMetaYaml,
  generateClientShareLinks,
} from '../v2ray/link-generator.js';

export interface SubscriptionRouteDeps {
  dbContext: DatabaseContext;
  threeXUiBridge: ThreeXUiBridge;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function registerSubscriptionRoutes(
  app: FastifyInstance,
  deps: SubscriptionRouteDeps,
): Promise<void> {
  const handleSubscription = async (subId: string, formatQuery: string | undefined, userAgent: string, hostHeader: string, reply: import('fastify').FastifyReply) => {
    const inbounds = await deps.threeXUiBridge.listInbounds();
    const matchedItems: Array<{
      inbound: (typeof inbounds)[number];
      client: (typeof inbounds)[number]['clients'][number];
    }> = [];

    for (const inbound of inbounds) {
      if (!inbound.enable) continue;
      for (const client of inbound.clients) {
        if (client.enable && client.subId === subId) {
          matchedItems.push({ inbound, client });
        }
      }
    }

    if (matchedItems.length === 0) {
      return reply.code(404).send({ error: 'Subscription not found or inactive' });
    }

    const cfRow = deps.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    let cleanIps: string[] = [];
    if (cfRow?.cleanIpsJson) {
      try {
        cleanIps = JSON.parse(cfRow.cleanIpsJson) as string[];
      } catch {
        cleanIps = [];
      }
    }

    const fallbackPublicHost =
      process.env.FOXROUTER_PUBLIC_HOST ??
      (hostHeader.split(':')[0] || '127.0.0.1');

    const linkOptions = {
      publicHost: fallbackPublicHost,
      cleanCloudflareIps: cleanIps,
    };

    const userInfoHeader = buildSubscriptionUserinfoHeader(matchedItems.map((m) => m.client));
    reply.header('Subscription-Userinfo', userInfoHeader);
    reply.header('Profile-Update-Interval', '6');
    reply.header('Profile-Title', `base64:${Buffer.from(`FoxRouter (${subId})`, 'utf8').toString('base64')}`);

    const uaLower = userAgent.toLowerCase();
    const fmt = (formatQuery ?? '').toLowerCase();

    // 1. Clash / Mihomo / Stash YAML
    if (
      fmt === 'clash' ||
      fmt === 'yaml' ||
      uaLower.includes('clash') ||
      uaLower.includes('mihomo') ||
      uaLower.includes('stash')
    ) {
      const yaml = generateClashMetaYaml(matchedItems, linkOptions);
      return reply
        .header('Content-Type', 'text/yaml; charset=utf-8')
        .send(yaml);
    }

    const allLinks = matchedItems.flatMap(({ inbound, client }) =>
      generateClientShareLinks(inbound, client, linkOptions),
    );

    // 2. JSON format (for Sing-box / programmatic inspection)
    if (fmt === 'json') {
      return reply.send({
        subId,
        userInfo: userInfoHeader,
        links: allLinks,
      });
    }

    // 3. Browser HTML Info Card when opened interactively by a human browser
    const isHumanBrowser =
      fmt === 'html' ||
      (fmt === '' &&
        uaLower.includes('mozilla/') &&
        !uaLower.includes('v2ray') &&
        !uaLower.includes('shadowrocket') &&
        !uaLower.includes('hiddify') &&
        !uaLower.includes('streisand') &&
        !uaLower.includes('nekobox') &&
        !uaLower.includes('sing-box'));

    if (isHumanBrowser) {
      const rowsHtml = allLinks
        .map(
          (l) => `
          <div style="background:#111827;border:1px solid #1f2937;border-radius:10px;padding:14px;margin-bottom:10px;">
            <div style="font-weight:600;color:#fb923c;margin-bottom:6px;">${escapeHtml(l.label)} <span style="font-size:12px;color:#9ca3af;">(${escapeHtml(l.protocol.toUpperCase())})</span></div>
            <code style="display:block;word-break:break-all;font-size:12px;color:#e5e7eb;background:#030712;padding:10px;border-radius:6px;">${escapeHtml(l.uri)}</code>
          </div>`,
        )
        .join('\n');

      const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FoxRouter Subscription · ${escapeHtml(subId)}</title>
</head>
<body style="background:#090d16;color:#f9fafb;font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;">
  <h1 style="font-size:22px;margin-bottom:6px;">FoxRouter Client Subscription</h1>
  <p style="color:#9ca3af;font-size:14px;margin-bottom:22px;">Subscription ID: <code>${escapeHtml(subId)}</code> · Quota Header: <code>${escapeHtml(userInfoHeader)}</code></p>
  ${rowsHtml}
</body>
</html>`;
      return reply.header('Content-Type', 'text/html; charset=utf-8').send(html);
    }

    // 4. Default: Standard Base64-encoded newline-joined share URIs
    const rawList = allLinks.map((l) => l.uri).join('\n');
    const base64Body = Buffer.from(rawList, 'utf8').toString('base64');
    return reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .send(base64Body);
  };

  app.get<{ Params: { subId: string }; Querystring: { format?: string } }>(
    '/sub/:subId',
    async (req, reply) => {
      return handleSubscription(
        req.params.subId,
        req.query.format,
        req.headers['user-agent'] ?? '',
        req.headers.host ?? '127.0.0.1',
        reply,
      );
    },
  );

  // Also support customized 3x-ui subscription paths (e.g. /sub_json/:subId or migrated custom /s-xyz/:subId)
  app.get<{ Params: { subId: string } }>('/sub_json/:subId', async (req, reply) => {
    return handleSubscription(
      req.params.subId,
      'json',
      req.headers['user-agent'] ?? '',
      req.headers.host ?? '127.0.0.1',
      reply,
    );
  });

  app.get<{ Params: { customPrefix: string; subId: string }; Querystring: { format?: string } }>(
    '/:customPrefix/:subId',
    async (req, reply) => {
      const { customPrefix, subId } = req.params;
      if (customPrefix === 'api' || customPrefix === 'assets') {
        return reply.callNotFound();
      }
      const row = deps.dbContext.db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.key, 'legacy_subscription_config'))
        .get();

      if (!row) {
        return reply.callNotFound();
      }

      try {
        const parsed = JSON.parse(row.valueJson) as {
          subPath?: string;
          subJsonPath?: string;
        };
        const cleanSub = (parsed.subPath ?? '').replace(/^\/+|\/+$/g, '');
        const cleanJson = (parsed.subJsonPath ?? '').replace(/^\/+|\/+$/g, '');

        if (cleanSub && customPrefix === cleanSub) {
          return handleSubscription(
            subId,
            req.query.format,
            req.headers['user-agent'] ?? '',
            req.headers.host ?? '127.0.0.1',
            reply,
          );
        }
        if (cleanJson && customPrefix === cleanJson) {
          return handleSubscription(
            subId,
            'json',
            req.headers['user-agent'] ?? '',
            req.headers.host ?? '127.0.0.1',
            reply,
          );
        }
      } catch {
        // Fall through to 404
      }
      return reply.callNotFound();
    },
  );
}
