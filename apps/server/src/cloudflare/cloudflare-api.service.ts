export interface CloudflareApiOptions {
  apiBaseUrl?: string;
  simulationMode?: boolean;
}

export interface CloudflareDnsRecord {
  name: string;
  type: 'A';
  content: string;
  proxied: false;
}

/** Cloudflare API adapter for DNS-only A records. FoxRouter does not use Cloudflare Tunnel or orange-cloud proxying. */
export class CloudflareApiService {
  private readonly apiBaseUrl: string;
  public readonly simulationMode: boolean;
  private readonly simDnsRecords = new Map<string, CloudflareDnsRecord>();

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

  getSimulatedDnsRecords(): CloudflareDnsRecord[] {
    return Array.from(this.simDnsRecords.values());
  }

  async verifyApiToken(apiToken: string): Promise<{ valid: boolean; status: string }> {
    if (this.simulationMode) {
      const valid = apiToken.trim().length >= 10 && apiToken !== 'INVALID_CF_TOKEN';
      return { valid, status: valid ? 'active' : 'invalid' };
    }
    const result = await this.cfRequest<{ status?: string }>('/user/tokens/verify', apiToken, {
      method: 'GET',
    });
    return { valid: result.status === 'active', status: result.status ?? 'unknown' };
  }

  async discoverZone(params: {
    apiToken: string;
    domainOrHostname: string;
  }): Promise<{ zoneId: string; zoneName: string }> {
    const clean = params.domainOrHostname
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');
    if (this.simulationMode) {
      const parts = clean.split('.').filter(Boolean);
      return { zoneId: 'sim-zone-auto-001', zoneName: parts.slice(-2).join('.') || clean };
    }

    const parts = clean.split('.').filter(Boolean);
    for (let i = 0; i <= parts.length - 2; i++) {
      const candidate = parts.slice(i).join('.');
      const zones = await this.cfRequest<Array<{ id: string; name: string }>>(
        `/zones?name=${encodeURIComponent(candidate)}&status=active`,
        params.apiToken,
        { method: 'GET' },
      );
      const match = zones.find((zone) => zone.name.toLowerCase() === candidate);
      if (match) return { zoneId: match.id, zoneName: match.name.toLowerCase() };
    }
    throw new Error(
      `Could not find an active Cloudflare zone for "${clean}". Check the domain and give the API token Zone:Read and DNS:Edit permissions.`,
    );
  }

  /** Replace conflicting A/AAAA/CNAME records with a DNS-only A record pointing to the VPS. */
  async ensureDnsARecord(params: {
    apiToken: string;
    zoneId: string;
    hostname: string;
    publicIp: string;
  }): Promise<CloudflareDnsRecord> {
    const host = params.hostname.trim().toLowerCase().replace(/\.$/, '');
    const ip = params.publicIp.trim();
    if (!host || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || ip.split('.').some((part) => Number(part) > 255)) {
      throw new Error('A valid hostname and public IPv4 address are required for the DNS A record.');
    }

    const record: CloudflareDnsRecord = { name: host, type: 'A', content: ip, proxied: false };
    if (this.simulationMode) {
      this.simDnsRecords.set(host, record);
      return record;
    }

    const existing = await this.cfRequest<Array<{ id: string; type: string; name: string }>>(
      `/zones/${encodeURIComponent(params.zoneId)}/dns_records?name=${encodeURIComponent(host)}`,
      params.apiToken,
      { method: 'GET' },
    );
    const exact = existing.filter((item) => item.name.toLowerCase() === host);
    const usableA = exact.find((item) => item.type.toUpperCase() === 'A');
    for (const conflict of exact) {
      const type = conflict.type.toUpperCase();
      if (conflict.id !== usableA?.id && ['A', 'AAAA', 'CNAME'].includes(type)) {
        await this.cfRequest(
          `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(conflict.id)}`,
          params.apiToken,
          { method: 'DELETE' },
        );
      }
    }

    const body = JSON.stringify({ type: 'A', name: host, content: ip, ttl: 1, proxied: false });
    if (usableA) {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records/${encodeURIComponent(usableA.id)}`,
        params.apiToken,
        { method: 'PUT', body },
      );
    } else {
      await this.cfRequest(
        `/zones/${encodeURIComponent(params.zoneId)}/dns_records`,
        params.apiToken,
        { method: 'POST', body },
      );
    }
    return record;
  }

  private async cfRequest<T>(endpoint: string, apiToken: string, init: RequestInit): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${apiToken}`);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(`${this.apiBaseUrl}${endpoint}`, { ...init, headers });
    const body = (await response.json()) as {
      success?: boolean;
      result?: T;
      errors?: Array<{ message?: string }>;
    };
    if (!response.ok || !body.success) {
      const message = body.errors?.map((error) => error.message).filter(Boolean).join('; ');
      throw new Error(`Cloudflare API ${endpoint} error: ${message || `HTTP ${response.status}`}`);
    }
    return body.result as T;
  }
}
