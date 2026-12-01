import { eq } from 'drizzle-orm';
import { CloudflareConfig } from '@foxrouter/shared';
import type { DatabaseContext } from '../db/index.js';
import { cloudflareSettings } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/vault.js';
import { CloudflareApiService, CloudflareDnsRecord } from './cloudflare-api.service.js';

export interface ConfigureDirectDnsInput {
  mode: 'off' | 'direct_dns';
  rootDomain: string;
  apiToken?: string;
  zoneId?: string;
  panelHostname?: string;
  subHostname?: string;
}

export class CloudflareDnsService {
  private cachedPublicIp: string | undefined;

  constructor(
    private readonly dbContext: DatabaseContext,
    private readonly cfApi: CloudflareApiService,
  ) {}

  async getStatus(): Promise<CloudflareConfig> {
    const row = this.getRow();
    return {
      mode: row?.mode === 'off' ? 'off' : 'direct_dns',
      rootDomain: row?.rootDomain ?? '',
      hasApiToken: Boolean(row?.encryptedApiToken),
      zoneId: row?.zoneId ?? '',
      panelHostname: row?.panelHostname ?? '',
      subHostname: row?.subHostname ?? '',
      publicIp: await this.resolvePublicIp(),
      dnsOnly: true,
    };
  }

  async configureAndSync(input: ConfigureDirectDnsInput): Promise<{
    status: CloudflareConfig;
    records: CloudflareDnsRecord[];
  }> {
    const existing = this.getRow();
    const rootDomain = normalizeHostname(input.rootDomain);
    const panelHostname = normalizeHostname(input.panelHostname || (rootDomain ? `panel.${rootDomain}` : ''));
    const subHostname = normalizeHostname(input.subHostname ?? '');
    let encryptedApiToken = existing?.encryptedApiToken ?? null;
    if (input.apiToken?.trim()) {
      encryptedApiToken = encryptSecret(input.apiToken.trim(), this.dbContext.masterKey);
    }

    let zoneId = input.zoneId?.trim() || existing?.zoneId || '';
    const apiToken = encryptedApiToken
      ? decryptSecret(encryptedApiToken, this.dbContext.masterKey)
      : '';
    if (input.mode === 'direct_dns' && apiToken && !zoneId && (rootDomain || panelHostname)) {
      const zone = await this.cfApi.discoverZone({
        apiToken,
        domainOrHostname: rootDomain || panelHostname,
      });
      zoneId = zone.zoneId;
    }

    const now = new Date().toISOString();
    const values = {
      id: 1,
      mode: input.mode,
      rootDomain,
      tunnelId: '',
      tunnelName: '',
      encryptedTunnelToken: null,
      encryptedApiToken,
      accountId: '',
      zoneId,
      panelHostname,
      subHostname,
      cleanIpsJson: '[]',
      authenticatedOriginPulls: false,
      vpsIpHiddenVerified: false,
      updatedAt: now,
    };
    this.dbContext.db
      .insert(cloudflareSettings)
      .values(values)
      .onConflictDoUpdate({ target: cloudflareSettings.id, set: values })
      .run();

    const records: CloudflareDnsRecord[] = [];
    if (input.mode === 'direct_dns' && apiToken && zoneId) {
      const publicIp = await this.resolvePublicIp();
      if (!publicIp) {
        throw new Error('Could not detect the VPS public IPv4. Set FOXROUTER_PUBLIC_HOST and save again.');
      }
      const hostnames = Array.from(new Set([panelHostname, subHostname].filter(Boolean)));
      for (const hostname of hostnames) {
        records.push(
          await this.cfApi.ensureDnsARecord({ apiToken, zoneId, hostname, publicIp }),
        );
      }
    }

    return { status: await this.getStatus(), records };
  }

  /** Converts saved legacy Tunnel/CNAME records to direct DNS-only A records on startup. */
  async syncSavedDns(): Promise<void> {
    const row = this.getRow();
    if (!row || row.mode === 'off' || !row.encryptedApiToken || !row.zoneId) return;
    const apiToken = decryptSecret(row.encryptedApiToken, this.dbContext.masterKey);
    const publicIp = await this.resolvePublicIp();
    if (!publicIp) return;
    const hostnames = Array.from(new Set([row.panelHostname, row.subHostname].filter(Boolean)));
    for (const hostname of hostnames) {
      await this.cfApi.ensureDnsARecord({ apiToken, zoneId: row.zoneId, hostname, publicIp });
    }
    this.dbContext.db
      .update(cloudflareSettings)
      .set({ mode: 'direct_dns', tunnelId: '', tunnelName: '', encryptedTunnelToken: null, accountId: '', updatedAt: new Date().toISOString() })
      .where(eq(cloudflareSettings.id, 1))
      .run();
  }

  private getRow() {
    return this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();
  }

  private async resolvePublicIp(): Promise<string> {
    const configured = (process.env.FOXROUTER_PUBLIC_HOST ?? '').trim();
    if (isIpv4(configured)) return configured;
    if (this.cachedPublicIp !== undefined) return this.cachedPublicIp;
    if (this.cfApi.simulationMode) {
      this.cachedPublicIp = '198.51.100.42';
      return this.cachedPublicIp;
    }
    try {
      const response = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(4000) });
      if (response.ok) {
        const ip = (await response.text()).trim();
        if (isIpv4(ip)) {
          this.cachedPublicIp = ip;
          return ip;
        }
      }
    } catch {
      // Return empty so the UI can ask for FOXROUTER_PUBLIC_HOST.
    }
    this.cachedPublicIp = '';
    return this.cachedPublicIp;
  }
}

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

function isIpv4(value: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255);
}
