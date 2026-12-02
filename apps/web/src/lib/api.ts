import type {
  CloudflareConfig,
  ConnectionProbeMode,
  ConnectionProbeResult,
  FastlyLocation,
  FirefoxAccount,
  HistoricalSeriesResponse,
  HistoryTimeframe,
  LiveTelemetryFrame,
  MigrationMode,
  NetworkBypassConfig,
  NonWebPortPolicy,
  ProxyPool,
  SignInSession,
  SwitchEvent,
  V2RayClient,
  V2RayInbound,
  WiseSwitchPolicy,
  XuiMigrationPreview,
} from '@foxrouter/shared';

export interface GeneratedClientLinkView {
  label: string;
  protocol: string;
  uri: string;
  wireguardConf?: string;
}

export type EnrichedV2RayClient = V2RayClient & {
  links: GeneratedClientLinkView[];
};

export type EnrichedV2RayInbound = Omit<V2RayInbound, 'clients'> & {
  clients: EnrichedV2RayClient[];
};

export interface LogEntry {
  id: string;
  timestamp: string;
  service: string;
  level: string;
  message: string;
}

export interface InboundDiagnosticsResult {
  available: boolean;
  inboundId: number;
  engine: string;
  checkedAt: string;
  processRunning: boolean | null;
  probe: {
    supported: boolean;
    kind: 'tcp' | 'none';
    endpoint: string | null;
    ok: boolean | null;
    error: string | null;
    note: string;
  };
  logs: string;
  reason?: string;
}

export interface ConvertInboundToRealityResult {
  ok: boolean;
  inbound: {
    id: number;
    remark: string;
    listen: string;
    port: number;
    transport: string;
    security: string;
    sni: string;
    path: string;
    realityPublicKey: string;
    realityShortId: string;
    realityDest: string;
  };
  transportChanged: { from: string; to: string } | null;
  links: Array<{ email: string; subId: string; uri: string | null }>;
}

export interface VlessConfigTestStep {
  id: string;
  label: string;
  status: 'ok' | 'fail' | 'skip' | 'info';
  detail: string;
  durationMs: number;
}

export interface VlessConfigTestResult {
  ok: boolean;
  checkedAt: string;
  durationMs: number;
  target: string;
  dialAddress: string;
  parseError: string | null;
  parsed: {
    endpointHost: string;
    port: number;
    transport: string;
    security: string;
    path: string;
    hostHeader: string;
    mode: string;
    sni: string;
    clientEmail: string;
    clientFlow: string;
    normalizations: string[];
    warnings: string[];
  } | null;
  steps: VlessConfigTestStep[];
}

class PanelApiClient {
  private token: string | null = localStorage.getItem('foxrouter_token');

  setToken(token: string | null): void {
    this.token = token;
    if (token) {
      localStorage.setItem('foxrouter_token', token);
    } else {
      localStorage.removeItem('foxrouter_token');
    }
  }

  getToken(): string | null {
    return this.token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(path, {
      ...init,
      credentials: 'include',
      headers,
    });

    if (res.status === 401 && !path.includes('/api/auth/login')) {
      this.setToken(null);
      throw new Error('UNAUTHORIZED');
    }

    const text = await res.text();
    if (!res.ok) {
      let errMsg = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) errMsg = parsed.error;
      } catch {
        if (text) errMsg = text;
      }
      throw new Error(errMsg);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async checkSession(): Promise<{
    authenticated: boolean;
    username: string;
    mustChangePassword: boolean;
  }> {
    return this.request('/api/auth/me');
  }

  async login(username: string, password: string): Promise<{
    ok: boolean;
    token: string;
    username: string;
    mustChangePassword: boolean;
  }> {
    const res = await this.request<{
      ok: boolean;
      token: string;
      username: string;
      mustChangePassword: boolean;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    this.setToken(res.token);
    return res;
  }

  async logout(): Promise<void> {
    await this.request('/api/auth/logout', { method: 'POST', body: '{}' });
    this.setToken(null);
  }

  async changePassword(username: string, newPassword: string): Promise<void> {
    await this.request('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ username, newPassword }),
    });
  }

  // Telemetry
  async getLiveTelemetry(): Promise<{
    latest: LiveTelemetryFrame;
    ringBuffer: LiveTelemetryFrame[];
  }> {
    return this.request('/api/telemetry/live');
  }

  async getTelemetryHistory(range: HistoryTimeframe): Promise<HistoricalSeriesResponse> {
    return this.request(`/api/telemetry/history?range=${range}`);
  }

  // Accounts & Wise Switching
  async getAccounts(): Promise<{
    accounts: FirefoxAccount[];
    policy: WiseSwitchPolicy;
    switchEvents: SwitchEvent[];
  }> {
    return this.request('/api/accounts');
  }

  async updateWisePolicy(policy: WiseSwitchPolicy): Promise<{ ok: boolean; policy: WiseSwitchPolicy }> {
    return this.request('/api/accounts/policy', {
      method: 'PUT',
      body: JSON.stringify(policy),
    });
  }

  async reorderAccounts(orderedIds: string[], poolId = 'pool-default'): Promise<void> {
    await this.request('/api/accounts/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds, poolId }),
    });
  }

  async activateAccountNow(accountId: string, poolId = 'pool-default'): Promise<{ ok: boolean; switchEvent: SwitchEvent }> {
    return this.request(`/api/accounts/${encodeURIComponent(accountId)}/activate`, {
      method: 'POST',
      body: JSON.stringify({ poolId }),
    });
  }

  async refreshAccountQuota(accountId: string): Promise<void> {
    await this.request(`/api/accounts/${encodeURIComponent(accountId)}/refresh`, {
      method: 'POST',
      body: '{}',
    });
  }

  async patchAccount(
    accountId: string,
    patch: { enabled?: boolean; poolId?: string; notes?: string; tags?: string[] },
  ): Promise<void> {
    await this.request(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.request(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'DELETE',
    });
  }

  // Interactive Sign-In, Bulk & .zip Backup
  async startSignIn(email: string, password: string): Promise<SignInSession> {
    return this.request('/api/accounts/signin/start', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  }

  async getSignInSession(sessionId: string): Promise<SignInSession> {
    return this.request(`/api/accounts/signin/${encodeURIComponent(sessionId)}`);
  }

  async verifySignIn(sessionId: string, code: string): Promise<SignInSession> {
    return this.request(`/api/accounts/signin/${encodeURIComponent(sessionId)}/verify`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  async resendSignInCode(sessionId: string): Promise<SignInSession> {
    return this.request(`/api/accounts/signin/${encodeURIComponent(sessionId)}/resend`, {
      method: 'POST',
      body: '{}',
    });
  }

  async cancelSignIn(sessionId: string): Promise<void> {
    await this.request(`/api/accounts/signin/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  }

  async getBulkQueue(): Promise<{
    queue: Array<{
      id: string;
      email: string;
      status: string;
      challengeType: string | null;
      signInSessionId: string | null;
      errorText: string | null;
    }>;
  }> {
    return this.request('/api/accounts/bulk');
  }

  async cancelBulkQueueItem(id: string): Promise<void> {
    await this.request(`/api/accounts/bulk/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** In-flight / awaiting-OTP / CAPTCHA / TOTP sign-ins plus actionable bulk queue rows. */
  async getPendingAccounts(): Promise<{
    sessions: SignInSession[];
    queue: Array<{
      id: string;
      email: string;
      status: string;
      challengeType: string | null;
      signInSessionId: string | null;
      errorText: string | null;
    }>;
  }> {
    return this.request('/api/accounts/pending');
  }

  async submitBulkAccounts(entries: Array<{ email: string; password: string; poolId?: string }>): Promise<{
    queue: Array<{
      id: string;
      email: string;
      status: string;
      challengeType: string | null;
      signInSessionId: string | null;
      errorText: string | null;
    }>;
  }> {
    return this.request('/api/accounts/bulk', {
      method: 'POST',
      body: JSON.stringify({ entries }),
    });
  }

  async inspectBackupZip(file: File): Promise<{
    accounts: Array<{ email: string; hasPassword: boolean; exists: boolean }>;
  }> {
    const fd = new FormData();
    fd.append('file', file);
    return this.request('/api/accounts/backup/inspect', { method: 'POST', body: fd });
  }

  async importBackupZip(file: File): Promise<{ ok: boolean; added: number; updated: number }> {
    const fd = new FormData();
    fd.append('file', file);
    return this.request('/api/accounts/backup/import', { method: 'POST', body: fd });
  }

  // Multi-Port Loopback Pools & Fastly Locations
  async getPools(): Promise<{ pools: ProxyPool[]; locations: FastlyLocation[] }> {
    return this.request('/api/pools');
  }

  async createPool(input: {
    name: string;
    listenPort: number;
    countryPin: string;
    transport: 'h2' | 'h3' | 'h1';
  }): Promise<{ ok: boolean; pool: ProxyPool }> {
    return this.request('/api/pools', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async deletePool(poolId: string): Promise<void> {
    await this.request(`/api/pools/${encodeURIComponent(poolId)}`, { method: 'DELETE' });
  }

  async pingLocations(): Promise<{ locations: FastlyLocation[] }> {
    return this.request('/api/locations/ping', { method: 'POST', body: '{}' });
  }

  // V2Ray Inbounds & Routing Policy
  async getInbounds(): Promise<{
    inbounds: EnrichedV2RayInbound[];
    nonWebPortPolicy: NonWebPortPolicy;
  }> {
    return this.request('/api/inbounds');
  }

  async diagnoseInbound(id: number): Promise<InboundDiagnosticsResult> {
    return this.request(`/api/inbounds/${id}/diagnostics`);
  }

  async getNewX25519Cert(): Promise<{ privateKey: string; publicKey: string; source: string }> {
    return this.request('/api/server/getNewX25519Cert');
  }

  async getNewUUID(): Promise<{ uuid: string }> {
    return this.request('/api/server/getNewUUID');
  }

  async testVlessConfig(uri: string, target?: string): Promise<VlessConfigTestResult> {
    return this.request('/api/diagnostics/vless-config', {
      method: 'POST',
      body: JSON.stringify(target ? { uri, target } : { uri }),
    });
  }

  async convertInboundToReality(id: number, sni?: string): Promise<ConvertInboundToRealityResult> {
    return this.request(`/api/inbounds/${id}/convert-to-reality`, {
      method: 'POST',
      body: JSON.stringify(sni?.trim() ? { sni: sni.trim() } : {}),
    });
  }

  async createInbound(
    payload: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    inbound: Omit<V2RayInbound, 'rawSettingsJson' | 'rawStreamSettingsJson' | 'rawSniffingJson'>;
  }> {
    return this.request('/api/inbounds', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteInbound(id: number): Promise<void> {
    await this.request(`/api/inbounds/${id}`, { method: 'DELETE' });
  }

  async addInboundClient(
    inboundId: number,
    payload: { id?: string; email: string; secret?: string; flow?: string; totalBytes?: number; expiryTime?: number },
  ): Promise<void> {
    await this.request(`/api/inbounds/${inboundId}/clients`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteInboundClient(inboundId: number, clientId: string): Promise<void> {
    await this.request(`/api/inbounds/${inboundId}/clients/${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
    });
  }

  async saveNonWebPortPolicy(policy: NonWebPortPolicy): Promise<void> {
    await this.request('/api/routing/non-web-policy', {
      method: 'PUT',
      body: JSON.stringify(policy),
    });
  }

  // Zero-Reconfig 3x-ui SQLite Migration
  async previewMigrationDb(file: File): Promise<XuiMigrationPreview> {
    const fd = new FormData();
    fd.append('file', file);
    return this.request('/api/migration/preview', { method: 'POST', body: fd });
  }

  async executeMigration(payload: {
    previewId: string;
    mode: MigrationMode;
    selectedInboundSourceIds: number[];
    targetPoolId: string;
    preserveSubscriptionPath: boolean;
  }): Promise<{
    ok: boolean;
    result: {
      migrationRunId: string;
      inboundsImported: number;
      clientsImported: number;
      preservedTrafficBytes: number;
      preservedSubscriptionPath: string;
      backupSnapshotPath: string;
    };
  }> {
    return this.request('/api/migration/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Direct DNS-only Cloudflare records (A -> VPS public IPv4; proxy disabled).
  async getCloudflareStatus(): Promise<CloudflareConfig> {
    return this.request('/api/cloudflare/status');
  }

  async saveCloudflareConfig(payload: Record<string, unknown>): Promise<{
    ok: boolean;
    status: CloudflareConfig;
    records: Array<{ name: string; type: 'A'; content: string; proxied: false }>;
  }> {
    return this.request('/api/cloudflare/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  async verifyCloudflareToken(apiToken: string): Promise<{ valid: boolean; status: string }> {
    return this.request('/api/cloudflare/verify-token', {
      method: 'POST',
      body: JSON.stringify({ apiToken }),
    });
  }

  async getDomainDiagnostics(): Promise<{
    mode: string;
    panelHostname: string;
    publicIp: string;
    publicPort: number;
    upstreamPort: number;
    dnsOnly: true;
    findings: Array<{
      code: string;
      severity: 'error' | 'warning' | 'info';
      title: string;
      detail: string;
      fix: string;
    }>;
  }> {
    return this.request('/api/cloudflare/domain-diagnostics');
  }

  // Network Bypass & Logs
  async getNetworkBypass(): Promise<{ config: NetworkBypassConfig }> {
    return this.request('/api/routing/network-bypass');
  }

  async saveNetworkBypass(config: NetworkBypassConfig): Promise<{ ok: boolean; config: NetworkBypassConfig }> {
    return this.request('/api/routing/network-bypass', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  }

  async testRelay(url: string): Promise<{
    ok: boolean;
    url: string;
    echNegotiated: boolean;
    latencyMs: number;
    steps: Array<{ step: string; status: string; detail: string }>;
  }> {
    return this.request('/api/routing/relay-test', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
  }

  async testConnectionAddress(payload: {
    target: string;
    poolId?: string;
    mode?: ConnectionProbeMode;
    timeoutMs?: number;
  }): Promise<ConnectionProbeResult> {
    return this.request('/api/routing/connection-test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getConnectionTestHistory(): Promise<{ history: ConnectionProbeResult[] }> {
    return this.request('/api/routing/connection-test/history');
  }

  async getRecentLogs(): Promise<{ entries: LogEntry[] }> {
    return this.request('/api/logs/recent');
  }
}

export const api = new PanelApiClient();

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${(bytes / Math.pow(k, i)).toFixed(decimals)} ${units[i]}`;
}

export function formatBpsToMbps(bytesPerSec: number): string {
  const mbps = (bytesPerSec * 8) / 1_000_000;
  return `${mbps.toFixed(1)} Mbps`;
}

export function countryFlagEmoji(code: string | null | undefined): string {
  if (!code || code.length !== 2) return '🌐';
  const upper = code.toUpperCase();
  return String.fromCodePoint(
    ...[...upper].map((ch) => 127397 + ch.charCodeAt(0)),
  );
}
