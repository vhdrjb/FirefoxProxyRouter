import { ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { eq } from 'drizzle-orm';
import {
  CloudflareConfig,
  CloudflareMode,
  CloudflareTunnelRoute,
  TunnelHealthStatus,
} from '@foxrouter/shared';
import type { ThreeXUiBridge } from '../bridges/threexui.bridge.js';
import type { DatabaseContext } from '../db/index.js';
import { cloudflareRoutes, cloudflareSettings } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/vault.js';
import {
  CloudflareApiService,
  generateCloudflareOriginFirewallScript,
} from './cloudflare-api.service.js';

export interface ConfigureCloudflareInput {
  mode: CloudflareMode;
  rootDomain: string;
  tunnelName?: string;
  tunnelToken?: string;
  apiToken?: string;
  accountId?: string;
  zoneId?: string;
  panelHostname?: string;
  subHostname?: string;
  cleanIps?: string[];
  authenticatedOriginPulls?: boolean;
}

export interface StealthVerificationResult {
  verified: boolean;
  hostnameChecked: string;
  resolvedIps: string[];
  cloudflareAnycastDetected: boolean;
  vpsPublicIpExposed: boolean;
  message: string;
}

function isCloudflareAnycastIpv4(ip: string): boolean {
  return (
    ip.startsWith('104.') ||
    ip.startsWith('172.64.') ||
    ip.startsWith('172.65.') ||
    ip.startsWith('172.66.') ||
    ip.startsWith('172.67.') ||
    ip.startsWith('162.158.') ||
    ip.startsWith('162.159.') ||
    ip.startsWith('188.114.') ||
    ip.startsWith('198.41.') ||
    ip.startsWith('141.101.')
  );
}

/**
 * Manages the `cloudflared` Zero-Trust Tunnel connector, automatic route generation
 * for Web Panel (`127.0.0.1:3000`), Subscription feeds, and Tunnel-exposed V2Ray Inbounds,
 * plus DNS Anycast stealth verification.
 */
export class CloudflareTunnelSupervisor {
  private childProc: ChildProcess | null = null;
  private tunnelStatus: TunnelHealthStatus = 'disconnected';
  private connectedEdgePops: string[] = [];
  private cachedPublicIp = '';
  /**
   * Origin port that Cloudflare Tunnel ingress points at.
   *
   * Both the internal connector (spawned by this process) and the dedicated
   * `foxrouter-cloudflared` container share the panel container's network namespace, so
   * the *in-container* Fastify port is correct — even when the panel is published on
   * another host port (e.g. `FOXROUTER_PANEL_PORT=8080`). Only override
   * `FOXROUTER_TUNNEL_ORIGIN_PORT` when cloudflared runs on the HOST, where it must use
   * the PUBLISHED port. A mismatch here is the usual cause of Cloudflare Error 502.
   */
  private readonly tunnelOriginPort: number;

  constructor(
    private readonly dbContext: DatabaseContext,
    private readonly cfApi: CloudflareApiService,
    private readonly threeXUiBridge: ThreeXUiBridge,
    private readonly panelLocalPort = Number(process.env.PORT ?? 3000),
  ) {
    const override = Number(process.env.FOXROUTER_TUNNEL_ORIGIN_PORT ?? '');
    this.tunnelOriginPort =
      Number.isFinite(override) && override > 0 ? override : this.panelLocalPort;
  }

  async getStatus(): Promise<CloudflareConfig> {
    const row = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    const routeRows = this.dbContext.db.select().from(cloudflareRoutes).all();
    const routes: CloudflareTunnelRoute[] = routeRows.map((r) => ({
      id: r.id,
      serviceType: r.serviceType as CloudflareTunnelRoute['serviceType'],
      hostname: r.hostname,
      pathPrefix: r.pathPrefix,
      localTargetUrl: r.localTargetUrl,
      http2Origin: r.http2Origin,
      inboundId: r.inboundId ?? null,
      enabled: r.enabled,
    }));

    let cleanIps: string[] = [];
    if (row?.cleanIpsJson) {
      try {
        cleanIps = JSON.parse(row.cleanIpsJson) as string[];
      } catch {
        cleanIps = [];
      }
    }

    let effectiveTunnelStatus: TunnelHealthStatus =
      row?.mode === 'tunnel' ? this.tunnelStatus : 'disconnected';
    const effectiveEdgePops = row?.mode === 'tunnel' ? [...this.connectedEdgePops] : [];

    // Probe external Docker `foxrouter-cloudflared` metrics on shared loopback (127.0.0.1:20241)
    if (
      row?.mode === 'tunnel' &&
      effectiveTunnelStatus !== 'healthy' &&
      !this.cfApi.simulationMode
    ) {
      try {
        const res = await fetch('http://127.0.0.1:20241/ready', {
          signal: AbortSignal.timeout(800),
        });
        if (res.ok) {
          const body = (await res.json()) as { readyConnections?: number };
          if ((body.readyConnections ?? 0) > 0) {
            effectiveTunnelStatus = 'healthy';
            if (effectiveEdgePops.length === 0) {
              effectiveEdgePops.push(`HTTP2/QUIC (${body.readyConnections} conns)`);
            }
          } else {
            effectiveTunnelStatus = 'connecting';
          }
        }
      } catch {
        // External cloudflared metrics endpoint not running yet
      }
    }

    return {
      mode: (row?.mode as CloudflareMode) ?? 'off',
      rootDomain: row?.rootDomain ?? '',
      tunnelId: row?.tunnelId ?? '',
      tunnelName: row?.tunnelName ?? 'foxrouter-vps-tunnel',
      hasTunnelToken: Boolean(row?.encryptedTunnelToken),
      hasApiToken: Boolean(row?.encryptedApiToken),
      accountId: row?.accountId ?? '',
      zoneId: row?.zoneId ?? '',
      tunnelStatus: effectiveTunnelStatus,
      connectedEdgePops: effectiveEdgePops,
      panelHostname: row?.panelHostname ?? '',
      subHostname: row?.subHostname ?? '',
      cleanIps,
      authenticatedOriginPulls: row?.authenticatedOriginPulls ?? true,
      vpsIpHiddenVerified: row?.vpsIpHiddenVerified ?? false,
      routes,
    };
  }

  /**
   * Returns the decrypted standalone `cloudflared` tunnel token (`eyJh...`) if present,
   * so Docker / CLI callers can start the external `cloudflared` container cleanly.
   */
  getDecryptedTunnelToken(): string | null {
    const row = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();
    if (!row?.encryptedTunnelToken) return null;
    try {
      return decryptSecret(row.encryptedTunnelToken, this.dbContext.masterKey);
    } catch {
      return null;
    }
  }

  /**
   * Saves Cloudflare Stealth configuration, provisions/updates the named Cloudflare Tunnel +
   * DNS CNAMEs when API credentials are supplied, rebuilds all ingress routes (locking tunnel
   * V2Ray inbounds to `127.0.0.1`), and starts/restarts the `cloudflared` connector.
   */
  async configureAndSync(input: ConfigureCloudflareInput): Promise<CloudflareConfig> {
    const existing = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    let rootDomain = input.rootDomain.trim().toLowerCase();
    let encryptedApiToken = existing?.encryptedApiToken ?? null;
    if (input.apiToken && input.apiToken.trim().length > 0) {
      encryptedApiToken = encryptSecret(input.apiToken.trim(), this.dbContext.masterKey);
    }

    let encryptedTunnelToken = existing?.encryptedTunnelToken ?? null;
    if (input.tunnelToken && input.tunnelToken.trim().length > 0) {
      encryptedTunnelToken = encryptSecret(
        input.tunnelToken.trim(),
        this.dbContext.masterKey,
      );
    }

    let tunnelId = existing?.tunnelId ?? '';
    const tunnelName = input.tunnelName?.trim() || existing?.tunnelName || 'foxrouter-vps-tunnel';
    let accountId = input.accountId?.trim() || existing?.accountId || '';
    let zoneId = input.zoneId?.trim() || existing?.zoneId || '';

    const rawApiToken = encryptedApiToken
      ? decryptSecret(encryptedApiToken, this.dbContext.masterKey)
      : '';

    // Auto-discover Cloudflare Zone ID & Account ID from domain/hostname if omitted
    const lookupHost =
      rootDomain || input.panelHostname?.trim().toLowerCase() || existing?.rootDomain || '';
    if (input.mode === 'tunnel' && rawApiToken && (!accountId || !zoneId) && lookupHost) {
      const discovered = await this.cfApi.discoverZoneAndAccount({
        apiToken: rawApiToken,
        domainOrHostname: lookupHost,
      });
      if (!zoneId) zoneId = discovered.zoneId;
      if (!accountId) accountId = discovered.accountId;
      if (!rootDomain) rootDomain = discovered.zoneName;
    }

    const panelHostname =
      input.panelHostname?.trim().toLowerCase() ||
      (rootDomain ? `panel.${rootDomain}` : '');
    const subHostname =
      input.subHostname?.trim().toLowerCase() ||
      (rootDomain ? `sub.${rootDomain}` : '');

    // Provision named tunnel automatically via Cloudflare API if API token + Account ID exist
    if (input.mode === 'tunnel' && rawApiToken && accountId) {
      const provisioned = await this.cfApi.ensureNamedTunnel({
        apiToken: rawApiToken,
        accountId,
        tunnelName,
        existingTunnelId: tunnelId || undefined,
      });
      tunnelId = provisioned.tunnelId;
      encryptedTunnelToken = encryptSecret(
        provisioned.tunnelToken,
        this.dbContext.masterKey,
      );
    } else if (input.mode === 'tunnel' && encryptedTunnelToken && !tunnelId) {
      // Extract tunnelId from standalone base64 eyJh... token if possible
      const rawTok = decryptSecret(encryptedTunnelToken, this.dbContext.masterKey);
      try {
        const parsedTok = JSON.parse(Buffer.from(rawTok, 'base64').toString('utf8')) as {
          t?: string;
        };
        if (parsedTok.t) {
          tunnelId = parsedTok.t;
        }
      } catch {
        tunnelId = `manual-${randomUUID().slice(0, 8)}`;
      }
    }

    const cleanIps = (input.cleanIps ?? []).map((ip) => ip.trim()).filter(Boolean);
    const nowIso = new Date().toISOString();

    this.dbContext.db
      .update(cloudflareSettings)
      .set({
        mode: input.mode,
        rootDomain,
        tunnelId,
        tunnelName,
        encryptedTunnelToken,
        encryptedApiToken,
        accountId,
        zoneId,
        panelHostname,
        subHostname,
        cleanIpsJson: JSON.stringify(cleanIps),
        authenticatedOriginPulls: input.authenticatedOriginPulls ?? true,
        updatedAt: nowIso,
      })
      .where(eq(cloudflareSettings.id, 1))
      .run();

    await this.rebuildAndSyncRoutes();

    if (input.mode === 'tunnel' && encryptedTunnelToken) {
      const tokenPlain = decryptSecret(encryptedTunnelToken, this.dbContext.masterKey);
      await this.startCloudflaredConnector(tokenPlain);
    } else {
      this.stop();
    }

    return this.getStatus();
  }

  /**
   * Rebuilds the `cloudflare_routes` table from Panel + Subscription + Tunnel-enabled V2Ray Inbounds,
   * enforces `listen: "127.0.0.1"` on Tunnel inbounds so no public port is opened on the VPS,
   * and pushes remote ingress + proxied DNS CNAMEs to Cloudflare API.
   */
  async rebuildAndSyncRoutes(): Promise<CloudflareTunnelRoute[]> {
    const cfRow = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    if (!cfRow || cfRow.mode === 'off') {
      this.dbContext.db.delete(cloudflareRoutes).run();
      return [];
    }

    const nowIso = new Date().toISOString();
    const desiredRoutes: CloudflareTunnelRoute[] = [];

    if (cfRow.panelHostname) {
      desiredRoutes.push({
        id: 'route-panel',
        serviceType: 'panel',
        hostname: cfRow.panelHostname,
        pathPrefix: '',
        localTargetUrl: `http://127.0.0.1:${this.tunnelOriginPort}`,
        http2Origin: false,
        inboundId: null,
        enabled: true,
      });
    }

    if (cfRow.subHostname && cfRow.subHostname !== cfRow.panelHostname) {
      desiredRoutes.push({
        id: 'route-subscription',
        serviceType: 'subscription',
        hostname: cfRow.subHostname,
        pathPrefix: '',
        localTargetUrl: `http://127.0.0.1:${this.tunnelOriginPort}`,
        http2Origin: false,
        inboundId: null,
        enabled: true,
      });
    }

    const inbounds = await this.threeXUiBridge.listInbounds();
    for (const inb of inbounds) {
      if (!inb.enable || inb.cloudflareExposure !== 'tunnel') continue;

      const hostname =
        inb.cloudflareHostname.trim() ||
        (cfRow.rootDomain ? `in-${inb.port}.${cfRow.rootDomain}` : '');

      if (!hostname) continue;

      // Enforce loopback-only binding on Tunnel-exposed Xray inbound so 0.0.0.0 is never exposed!
      if (inb.listen !== '127.0.0.1' || inb.cloudflareHostname !== hostname) {
        await this.threeXUiBridge.updateInbound(inb.id, {
          listen: '127.0.0.1',
          cloudflareHostname: hostname,
        });
      }

      desiredRoutes.push({
        id: `route-inb-${inb.id}`,
        serviceType: 'v2ray_inbound',
        hostname,
        pathPrefix: '',
        localTargetUrl: `http://127.0.0.1:${inb.port}`,
        http2Origin: inb.transport === 'grpc',
        inboundId: inb.id,
        enabled: true,
      });
    }

    this.dbContext.db.delete(cloudflareRoutes).run();
    for (const r of desiredRoutes) {
      this.dbContext.db
        .insert(cloudflareRoutes)
        .values({
          id: r.id,
          serviceType: r.serviceType,
          hostname: r.hostname,
          pathPrefix: r.pathPrefix,
          localTargetUrl: r.localTargetUrl,
          http2Origin: r.http2Origin,
          inboundId: r.inboundId,
          enabled: r.enabled,
          createdAt: nowIso,
        })
        .run();
    }

    // Orange-Cloud CDN (cdn_origin_lock): create proxied A records (orange cloud) to the VPS
    // public IP so the hostname resolves THROUGH Cloudflare instead of returning Error 1003.
    if (cfRow.mode === 'cdn_origin_lock' && cfRow.encryptedApiToken && cfRow.zoneId) {
      const apiToken = decryptSecret(cfRow.encryptedApiToken, this.dbContext.masterKey);
      const publicIp = await this.resolveOriginIp();
      if (publicIp) {
        const uniqueHostnames = Array.from(new Set(desiredRoutes.map((r) => r.hostname)));
        for (const hostname of uniqueHostnames) {
          try {
            await this.cfApi.ensureProxiedARecord({
              apiToken,
              zoneId: cfRow.zoneId,
              hostname,
              publicIp,
            });
          } catch {
            // A single DNS failure must not abort the whole sync
          }
        }
        this.dbContext.db
          .update(cloudflareSettings)
          .set({ updatedAt: nowIso })
          .where(eq(cloudflareSettings.id, 1))
          .run();
      }
    }

    // Push remote ingress + proxied DNS CNAMEs if API Token is configured
    if (cfRow.mode === 'tunnel' && cfRow.encryptedApiToken && cfRow.tunnelId) {
      const apiToken = decryptSecret(cfRow.encryptedApiToken, this.dbContext.masterKey);
      if (cfRow.accountId) {
        await this.cfApi.syncTunnelIngress({
          apiToken,
          accountId: cfRow.accountId,
          tunnelId: cfRow.tunnelId,
          routes: desiredRoutes,
        });
      }
      if (cfRow.zoneId) {
        const uniqueHostnames = Array.from(new Set(desiredRoutes.map((r) => r.hostname)));
        for (const hostname of uniqueHostnames) {
          await this.cfApi.ensureProxiedCname({
            apiToken,
            zoneId: cfRow.zoneId,
            hostname,
            tunnelId: cfRow.tunnelId,
          });
        }
      }
    }

    return desiredRoutes;
  }

  /**
   * Verifies that the configured public domain resolves exclusively to Cloudflare Anycast IPs
   * (`AS13335`) and NEVER exposes the Ubuntu VPS's public IP address.
   */
  async verifyVpsIpStealth(vpsPublicIp?: string): Promise<StealthVerificationResult> {
    const cfRow = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    const targetHost =
      cfRow?.panelHostname || cfRow?.subHostname || cfRow?.rootDomain || '';

    if (!targetHost) {
      return {
        verified: false,
        hostnameChecked: '',
        resolvedIps: [],
        cloudflareAnycastDetected: false,
        vpsPublicIpExposed: false,
        message: 'No Cloudflare hostname configured yet.',
      };
    }

    let resolvedIps: string[] = [];
    if (this.cfApi.simulationMode) {
      resolvedIps = ['104.21.48.112', '172.67.192.44'];
    } else {
      try {
        resolvedIps = await dns.resolve4(targetHost);
      } catch (err) {
        return {
          verified: false,
          hostnameChecked: targetHost,
          resolvedIps: [],
          cloudflareAnycastDetected: false,
          vpsPublicIpExposed: false,
          message: `DNS lookup failed for ${targetHost}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const vpsIpExposed = Boolean(vpsPublicIp && resolvedIps.includes(vpsPublicIp.trim()));
    const allCloudflare =
      resolvedIps.length > 0 && resolvedIps.every((ip) => isCloudflareAnycastIpv4(ip));
    const verified = allCloudflare && !vpsIpExposed;

    this.dbContext.db
      .update(cloudflareSettings)
      .set({
        vpsIpHiddenVerified: verified,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(cloudflareSettings.id, 1))
      .run();

    return {
      verified,
      hostnameChecked: targetHost,
      resolvedIps,
      cloudflareAnycastDetected: allCloudflare,
      vpsPublicIpExposed: vpsIpExposed,
      message: verified
        ? `${targetHost} resolves exclusively to Cloudflare Anycast edge (${resolvedIps.join(', ')}) — Ubuntu VPS IP is 100% cloaked.`
        : vpsIpExposed
          ? `WARNING: ${targetHost} exposes your raw Ubuntu VPS IP! Enable Orange-Cloud Proxy or CNAME to your Cloudflare Tunnel.`
          : `${targetHost} resolved to ${resolvedIps.join(', ') || 'none'}; verify Cloudflare proxy status.`,
    };
  }

  getOriginFirewallScript(sshPort = 22, resetExistingRules?: boolean): string {
    const cfRow = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    const mode = cfRow?.mode === 'cdn_origin_lock' ? 'cdn_origin_lock' : 'tunnel';
    return generateCloudflareOriginFirewallScript({ sshPort, mode, resetExistingRules });
  }

  stop(): void {
    if (this.childProc) {
      this.childProc.kill('SIGTERM');
      this.childProc = null;
    }
    this.tunnelStatus = 'disconnected';
    this.connectedEdgePops = [];
  }

  /**
   * Restarts the saved Tunnel connector on Panel boot so a proxied
   * `<uuid>.cfargotunnel.com` CNAME never points at a dead tunnel (Cloudflare 1033).
   */
  async resumeSavedTunnelOnBoot(): Promise<void> {
    const row = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();
    if (row?.mode === 'tunnel' && row.encryptedTunnelToken) {
      try {
        const tokenPlain = decryptSecret(row.encryptedTunnelToken, this.dbContext.masterKey);
        await this.startCloudflaredConnector(tokenPlain);
      } catch {
        // Ignore boot-time tunnel credential errors; the Panel shows `error` status.
      }
    }
  }

  /**
   * Panel action: (re)connect the saved Tunnel connector and report live readiness.
   * Never throws — returns the current status so the UI can render the result.
   */
  async restartConnector(): Promise<{
    status: CloudflareConfig;
    readiness: { readyConnections: number; external: boolean; originPort: number };
  }> {
    try {
      const row = this.dbContext.db
        .select()
        .from(cloudflareSettings)
        .where(eq(cloudflareSettings.id, 1))
        .get();
      if (row?.mode === 'tunnel' && row.encryptedTunnelToken) {
        const tokenPlain = decryptSecret(row.encryptedTunnelToken, this.dbContext.masterKey);
        // Force a fresh spawn: drop the current child so token changes take effect.
        this.stop();
        await this.startCloudflaredConnector(tokenPlain);
      }
      // Give the edge a brief moment to register before probing readiness.
      await new Promise((r) => setTimeout(r, 750));
    } catch {
      // Status/readiness below still describes the failure for the UI.
    }
    return {
      status: await this.getStatus(),
      readiness: await this.probeConnector(),
    };
  }

  /**
   * Reads the `cloudflared --metrics` endpoint (`127.0.0.1:20241/ready`) to learn whether
   * a connector is actually attached to the tunnel. `readyConnections === 0` while a
   * proxied `<uuid>.cfargotunnel.com` CNAME exists is exactly Cloudflare Error 1033.
   */
  async probeConnector(): Promise<{ readyConnections: number; external: boolean; originPort: number }> {
    try {
      const res = await fetch('http://127.0.0.1:20241/ready', {
        signal: AbortSignal.timeout(900),
      });
      if (!res.ok) {
        return { readyConnections: 0, external: false, originPort: this.tunnelOriginPort };
      }
      const body = (await res.json()) as { readyConnections?: number };
      return {
        readyConnections: body.readyConnections ?? -1,
        external: this.childProc === null,
        originPort: this.tunnelOriginPort,
      };
    } catch {
      return { readyConnections: 0, external: false, originPort: this.tunnelOriginPort };
    }
  }

  /** Detects the dedicated `foxrouter-cloudflared` container metrics endpoint on the shared loopback. */
  /** Resolves the origin IPv4 used for Orange-Cloud CDN `A` records. */
  private async resolveOriginIp(): Promise<string> {
    const envHost = (process.env.FOXROUTER_PUBLIC_HOST ?? '').trim();
    if (/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(envHost)) {
      this.cachedPublicIp = envHost;
      return envHost;
    }
    if (this.cfApi.simulationMode) {
      // Deterministic documentation-range IP so simulation demos/tests stay offline.
      return '203.0.113.10';
    }
    return this.detectPublicIp();
  }

  /**
   * Best-effort public IPv4 of this VPS, used to build proxied `A` records in
   * Orange-Cloud CDN (`cdn_origin_lock`) mode. Never throws.
   */
  private async detectPublicIp(): Promise<string> {
    const cached = this.cachedPublicIp;
    if (cached) return cached;
    for (const url of ['https://api.ipify.org', 'https://icanhazip.com']) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) continue;
        const ip = (await res.text()).trim();
        if (/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(ip)) {
          this.cachedPublicIp = ip;
          return ip;
        }
      } catch {
        // Try next resolver
      }
    }
    return '';
  }

  private async isExternalCloudflaredActive(): Promise<boolean> {
    if (this.cfApi.simulationMode) return false;
    try {
      const res = await fetch('http://127.0.0.1:20241/ready', {
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { readyConnections?: number };
      return (body.readyConnections ?? 0) > 0;
    } catch {
      return false;
    }
  }

  private async startCloudflaredConnector(tunnelToken: string): Promise<void> {
    if (this.cfApi.simulationMode) {
      this.tunnelStatus = 'healthy';
      this.connectedEdgePops = ['ARN04 (Stockholm)', 'FRA18 (Frankfurt)', 'AMS07 (Amsterdam)'];
      return;
    }

    // Never double-spawn a connector when the dedicated cloudflared container is already healthy.
    if (!this.childProc && (await this.isExternalCloudflaredActive())) {
      this.tunnelStatus = 'healthy';
      return;
    }

    this.stop();
    this.tunnelStatus = 'connecting';

    try {
      const bin = process.env.CLOUDFLARED_BIN ?? 'cloudflared';
      const protocol = process.env.CLOUDFLARED_PROTOCOL ?? 'http2';
      const proc = spawn(
        bin,
        ['tunnel', '--no-autoupdate', '--protocol', protocol, 'run', '--token', tunnelToken],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      this.childProc = proc;

      const parseLogLine = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (text.includes('Registered tunnel connection')) {
          this.tunnelStatus = 'healthy';
          const locMatch = text.match(/location=([a-zA-Z0-9]+)/);
          if (locMatch?.[1]) {
            const pop = locMatch[1].toUpperCase();
            if (!this.connectedEdgePops.includes(pop)) {
              this.connectedEdgePops.push(pop);
            }
          }
        }
      };

      proc.stdout?.on('data', parseLogLine);
      proc.stderr?.on('data', parseLogLine);
      proc.on('error', () => {
        this.tunnelStatus = 'error';
      });
      proc.on('exit', () => {
        if (this.childProc === proc) {
          this.tunnelStatus = 'disconnected';
          this.childProc = null;
        }
      });
    } catch {
      this.tunnelStatus = 'error';
    }
  }
}
