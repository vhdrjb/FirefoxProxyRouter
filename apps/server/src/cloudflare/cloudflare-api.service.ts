import { randomBytes, randomUUID } from 'node:crypto';
import { CloudflareTunnelRoute } from '@foxrouter/shared';

export interface CloudflareApiOptions {
  apiBaseUrl?: string;
  simulationMode?: boolean;
}

export interface ProvisionedTunnelResult {
  tunnelId: string;
  tunnelName: string;
  tunnelToken: string;
  cnameTarget: string;
}

export interface CloudflareIngressRulePayload {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: {
    http2Origin?: boolean;
    noTLSVerify?: boolean;
  };
}

/** Official Cloudflare Anycast IPv4 & IPv6 CIDR blocks (AS13335) */
export const CLOUDFLARE_IPV4_CIDRS = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
] as const;

export const CLOUDFLARE_IPV6_CIDRS = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
] as const;

/**
 * Generates an Ubuntu UFW / iptables Origin Lockdown script restricting TCP/UDP 443
 * exclusively to official Cloudflare edge CIDRs (used in `cdn_origin_lock` mode).
 */
export function generateCloudflareOriginFirewallScript(options: {
  sshPort?: number;
  mode: 'tunnel' | 'cdn_origin_lock';
  resetExistingRules?: boolean;
}): string {
  const sshPort = options.sshPort ?? 22;
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# FoxRouter — Automated Ubuntu VPS IP Cloaking Firewall Script',
    `# Generated Mode: ${options.mode}`,
    '',
  ];

  // Tunnel mode only ever needs SSH, so a destructive `ufw --force reset` is pointless and
  // can wipe unrelated operator rules. Default keeps it for the origin-lock profiles.
  if (options.resetExistingRules ?? options.mode !== 'tunnel') {
    lines.push('ufw --force reset');
  }
  lines.push(
    'ufw default deny incoming',
    'ufw default allow outgoing',
    `ufw allow ${sshPort}/tcp comment "FoxRouter SSH Admin Access"`,
  );

  if (options.mode === 'tunnel') {
    lines.push(
      '# Cloudflare Tunnel (cloudflared) is EGRESS-ONLY and requires ZERO open public proxy or panel ports.',
      '# All panel, subscription, and WS/XHTTP/gRPC V2Ray traffic traverses outbound QUIC/H2 tunnel.',
      '# UFW cannot cause Cloudflare Error 1033 (no connector attached to the tunnel) or 502',
      '# (origin unreachable). Verify readiness with: curl -s http://127.0.0.1:20241/ready',
    );
  } else {
    lines.push(
      '',
      '# Allow HTTPS :443 ONLY from verified Cloudflare Anycast IPv4/IPv6 ranges (AS13335)',
    );
    for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
      lines.push(`ufw allow proto tcp from ${cidr} to any port 443 comment "Cloudflare IPv4"`);
    }
    for (const cidr of CLOUDFLARE_IPV6_CIDRS) {
      lines.push(`ufw allow proto tcp from ${cidr} to any port 443 comment "Cloudflare IPv6"`);
    }
  }

  lines.push('', 'ufw --force enable', 'ufw status numbered', '');
  return lines.join('\n');
}

/**
 * Compiles Cloudflare Tunnel remote ingress rules from FoxRouter's route table,
 * automatically enabling `http2Origin: true` for gRPC inbounds and terminating with `http_status:404`.
 */
export function buildCloudflareTunnelIngressPayload(
  routes: CloudflareTunnelRoute[],
): { config: { ingress: CloudflareIngressRulePayload[] } } {
  const activeRoutes = routes.filter((r) => r.enabled && r.hostname.trim().length > 0);
  const ingress: CloudflareIngressRulePayload[] = activeRoutes.map((route) => {
    const rule: CloudflareIngressRulePayload = {
      hostname: route.hostname.trim(),
      service: route.localTargetUrl,
    };
    if (route.pathPrefix && route.pathPrefix.trim().length > 0) {
      rule.path = route.pathPrefix.trim();
    }
    if (route.http2Origin) {
      rule.originRequest = {
        http2Origin: true,
      };
    }
    return rule;
  });

  // Cloudflare requires the final ingress rule to be a catch-all without hostname
  ingress.push({
    service: 'http_status:404',
  });

  return { config: { ingress } };
}

/**
 * Cloudflare REST API v4 client for automated Tunnel creation, remote ingress sync,
 * and proxied (`orange-cloud`) DNS CNAME provisioning.
 */
export class CloudflareApiService {
  private readonly apiBaseUrl: string;
  public readonly simulationMode: boolean;

  private readonly simDnsRecords = new Map<string, { name: string; content: string; proxied: boolean }>();
  private lastSyncedIngress: CloudflareIngressRulePayload[] = [];

  constructor(options: CloudflareApiOptions = {}) {
    this.apiBaseUrl = (
      options.apiBaseUrl ??
      process.env.CLOUDFLARE_API_BASE_URL ??
      'https://api.cloudflare.com/client/v4'
    ).replace(/\/+$/, '');
    this.simulationMode =
      options.simulationMode ??
      (process.env.CLOUDFLARE_SIMULATION === '1' || process.env.NODE_ENV === 'test');
  }

  getSimulatedDnsRecords() {
    return Array.from(this.simDnsRecords.values());
  }

  getLastSyncedIngress(): CloudflareIngressRulePayload[] {
    return [...this.lastSyncedIngress];
  }

  async verifyApiToken(apiToken: string): Promise<{ valid: boolean; status: string }> {
    if (this.simulationMode) {
      const ok = apiToken.trim().length >= 10 && apiToken !== 'INVALID_CF_TOKEN';
      return { valid: ok, status: ok ? 'active' : 'invalid' };
    }

    const res = await this.cfRequest<{ status?: string }>('/user/tokens/verify', apiToken, {
      method: 'GET',
    });
    return {
      valid: res.status === 'active',
      status: res.status ?? 'unknown',
    };
  }

  /**
   * Automatically resolves Cloudflare `zoneId` and `accountId` from a domain name
   * (supports either root domain `example.com` or subdomain `panel.example.com`).
   */
  async discoverZoneAndAccount(params: {
    apiToken: string;
    domainOrHostname: string;
  }): Promise<{ zoneId: string; zoneName: string; accountId: string }> {
    const clean = params.domainOrHostname
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');

    if (this.simulationMode) {
      const parts = clean.split('.').filter(Boolean);
      const zoneName = parts.length >= 2 ? parts.slice(-2).join('.') : clean;
      return {
        zoneId: 'sim-zone-auto-001',
        zoneName,
        accountId: 'sim-account-auto-001',
      };
    }

    const parts = clean.split('.').filter(Boolean);
    const candidates: string[] = [];
    for (let i = 0; i <= parts.length - 2; i++) {
      candidates.push(parts.slice(i).join('.'));
    }
    if (candidates.length === 0 && clean) {
      candidates.push(clean);
    }

    for (const candidate of candidates) {
      const zones = await this.cfRequest<
        Array<{ id: string; name: string; account?: { id?: string } }>
      >(`/zones?name=${encodeURIComponent(candidate)}&status=active`, params.apiToken, {
        method: 'GET',
      });
      const match = zones.find((z) => z.name.toLowerCase() === candidate);
      if (match?.id) {
        let accountId = match.account?.id ?? '';
        if (!accountId) {
          const accounts = await this.cfRequest<Array<{ id: string }>>(
            '/accounts?per_page=5',
            params.apiToken,
            { method: 'GET' },
          );
          accountId = accounts[0]?.id ?? '';
        }
        return {
          zoneId: match.id,
          zoneName: match.name.toLowerCase(),
          accountId,
        };
      }
    }

    throw new Error(
      `Could not find an active Cloudflare Zone matching "${clean}". Ensure the domain is active on Cloudflare and the API Token has Zone:Read + DNS:Edit + Cloudflare Tunnel:Edit permissions.`,
    );
  }

  async ensureNamedTunnel(params: {
    apiToken: string;
    accountId: string;
    tunnelName: string;
    existingTunnelId?: string;
  }): Promise<ProvisionedTunnelResult> {
    if (this.simulationMode) {
      const tunnelId = params.existingTunnelId || randomUUID();
      const rawTokenObj = {
        a: params.accountId || 'sim-account',
        t: tunnelId,
        s: randomBytes(32).toString('base64'),
      };
      const tunnelToken = Buffer.from(JSON.stringify(rawTokenObj), 'utf8').toString('base64');
      return {
        tunnelId,
        tunnelName: params.tunnelName,
        tunnelToken,
        cnameTarget: `${tunnelId}.cfargotunnel.com`,
      };
    }

    let tunnelId = params.existingTunnelId ?? '';
    if (!tunnelId) {
      const existingList = await this.cfRequest<
        Array<{ id: string; name: string; config_src?: string; deleted_at?: string | null }>
      >(
        `/accounts/${encodeURIComponent(params.accountId)}/cfd_tunnel?name=${encodeURIComponent(params.tunnelName)}&is_deleted=false`,
        params.apiToken,
        { method: 'GET' },
      );
      const found = existingList.find(
        (t) => !t.deleted_at && t.name === params.tunnelName && t.config_src !== 'local',
      );
      if (found?.id) {
        tunnelId = found.id;
      } else {
        const effectiveName = existingList.some((t) => !t.deleted_at && t.name === params.tunnelName)
          ? `${params.tunnelName}-remote`
          : params.tunnelName;
        const secret = randomBytes(32).toString('base64');
        const created = await this.cfRequest<{ id: string }>(
          `/accounts/${encodeURIComponent(params.accountId)}/cfd_tunnel`,
          params.apiToken,
          {
            method: 'POST',
            body: JSON.stringify({
              name: effectiveName,
              tunnel_secret: secret,
              config_src: 'cloudflare',
            }),
          },
        );
        tunnelId = created.id;
      }
    }

    const tokenStr = await this.cfRequest<string>(
      `/accounts/${encodeURIComponent(params.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
      params.apiToken,
      { method: 'GET' },
    );

    return {
      tunnelId,
      tunnelName: params.tunnelName,
      tunnelToken: tokenStr,
      cnameTarget: `${tunnelId}.cfargotunnel.com`,
    };
  }

  async syncTunnelIngress(params: {
    apiToken: string;
    accountId: string;
    tunnelId: string;
    routes: CloudflareTunnelRoute[];
  }): Promise<CloudflareIngressRulePayload[]> {
    const payload = buildCloudflareTunnelIngressPayload(params.routes);
    this.lastSyncedIngress = payload.config.ingress;

    if (this.simulationMode) {
      return payload.config.ingress;
    }

    await this.cfRequest(
      `/accounts/${encodeURIComponent(params.accountId)}/cfd_tunnel/${encodeURIComponent(params.tunnelId)}/configurations`,
      params.apiToken,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
    return payload.config.ingress;
  }

  async ensureProxiedCname(params: {
    apiToken: string;
    zoneId: string;
    hostname: string;
    tunnelId: string;
  }): Promise<{ hostname: string; target: string; proxied: true }> {
    const target = `${params.tunnelId}.cfargotunnel.com`;
    const host = params.hostname.trim().toLowerCase();

    if (this.simulationMode) {
      this.simDnsRecords.set(host, {
        name: host,
        content: target,
        proxied: true,
      });
      return { hostname: host, target, proxied: true };
    }

    const existing = await this.cfRequest<Array<{ id: string; type: string; name: string }>>(
      `/zones/${encodeURIComponent(params.zoneId)}/dns_records?name=${encodeURIComponent(host)}`,
      params.apiToken,
      { method: 'GET' },
    );

    const recordBody = JSON.stringify({
      type: 'CNAME',
      name: host,
      content: target,
      ttl: 1, // Auto TTL
      proxied: true,
    });

    const exactMatches = existing.filter((r) => r.name.toLowerCase() === host);
    const existingCname = exactMatches.find((r) => r.type.toUpperCase() === 'CNAME');

    // Remove conflicting A / AAAA / TXT records on the same hostname so Cloudflare allows CNAME creation
    for (const conflict of exactMatches) {
      if (conflict.id !== existingCname?.id && (conflict.type === 'A' || conflict.type === 'AAAA')) {
        await this.cfRequest(
          `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(conflict.id)}`,
          params.apiToken,
          { method: 'DELETE' },
        );
      }
    }

    if (existingCname?.id) {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(existingCname.id)}`,
        params.apiToken,
        { method: 'PUT', body: recordBody },
      );
    } else {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records`,
        params.apiToken,
        { method: 'POST', body: recordBody },
      );
    }

    return { hostname: host, target, proxied: true };
  }

  /**
   * Orange-Cloud CDN (`cdn_origin_lock`) mode DNS: creates a proxied split-brain `A` record
   * (`<hostname>` -> VPS public IP, orange cloud ON) so requests hit Cloudflare's edge and are
   * forwarded to the origin — never a raw-IP request that returns Error 1003.
   *
   * Any conflicting `CNAME` / `AAAA` on the exact hostname is replaced, because a hostname can
   * only hold a single record set and a stale CNAME would otherwise shadow the origin A record.
   */
  async ensureProxiedARecord(params: {
    apiToken: string;
    zoneId: string;
    hostname: string;
    publicIp: string;
  }): Promise<{ hostname: string; target: string; proxied: true } | null> {
    const host = params.hostname.trim().toLowerCase();
    const ip = params.publicIp.trim();
    if (!host || !/^[0-9a-fA-F:.]+$/.test(ip)) {
      return null;
    }

    if (this.simulationMode) {
      this.simDnsRecords.set(host, { name: host, content: ip, proxied: true });
      return { hostname: host, target: ip, proxied: true };
    }

    const existing = await this.cfRequest<Array<{ id: string; type: string; name: string }>>(
      `/zones/${encodeURIComponent(params.zoneId)}/dns_records?name=${encodeURIComponent(host)}`,
      params.apiToken,
      { method: 'GET' },
    );
    const exactMatches = existing.filter((r) => r.name.toLowerCase() === host);
    const isV6 = ip.includes(':');
    const wantedType = isV6 ? 'AAAA' : 'A';
    const existingMatch = exactMatches.find((r) => r.type.toUpperCase() === wantedType);

    // Drop conflicting record types on the same name (CNAME collides with A/AAAA).
    for (const conflict of exactMatches) {
      const type = conflict.type.toUpperCase();
      if (conflict.id !== existingMatch?.id && (type === 'CNAME' || type === 'A' || type === 'AAAA')) {
        await this.cfRequest(
          `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(conflict.id)}`,
          params.apiToken,
          { method: 'DELETE' },
        );
      }
    }

    const recordBody = JSON.stringify({
      type: wantedType,
      name: host,
      content: ip,
      ttl: 1,
      proxied: true,
    });

    if (existingMatch?.id) {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(existingMatch.id)}`,
        params.apiToken,
        { method: 'PUT', body: recordBody },
      );
    } else {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records`,
        params.apiToken,
        { method: 'POST', body: recordBody },
      );
    }

    return { hostname: host, target: ip, proxied: true };
  }

  private async cfRequest<T>(
    endpoint: string,
    apiToken: string,
    init: RequestInit,
  ): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${apiToken}`);
    headers.set('Content-Type', 'application/json');

    const res = await fetch(`${this.apiBaseUrl}${endpoint}`, {
      ...init,
      headers,
    });
    const body = (await res.json()) as {
      success?: boolean;
      result?: T;
      errors?: Array<{ message?: string }>;
    };
    if (!res.ok || !body.success) {
      const errMsg = body.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      throw new Error(`Cloudflare API ${endpoint} error: ${errMsg}`);
    }
    return body.result as T;
  }
}
