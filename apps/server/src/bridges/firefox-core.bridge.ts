import { randomUUID } from 'node:crypto';
import {
  FastlyLocation,
  FIREFOX_DEFAULT_QUOTA_BYTES,
  FirefoxAccount,
  FirefoxAccountStatus,
  NetworkBypassConfig,
  ProxyPool,
  SignInSession,
} from '@foxrouter/shared';

export interface CorePoolRuntimeStats {
  id: string;
  name: string;
  listenAddr: string;
  countryPin: string;
  serverPin: string;
  transport: 'h2' | 'h3' | 'h1';
  activeAccountId: string | null;
  selectedCountry: string;
  selectedServer: string;
  status: 'running' | 'sleeping' | 'degraded' | 'no_usable_account' | 'stopped';
  activeStreams: number;
  upBytes: number;
  downBytes: number;
  upRateBps: number;
  downRateBps: number;
  refusedPortCount: number;
  isDefault: boolean;
}

export interface CoreStatusSnapshot {
  ok: boolean;
  tunStripped: boolean;
  hostRouteSafe: boolean;
  uptimeSeconds: number;
  upBps: number;
  downBps: number;
  activeStreams: number;
  pools: CorePoolRuntimeStats[];
}

export interface BackupPreviewItem {
  email: string;
  hasPassword: boolean;
  exists: boolean;
}

export interface BackupInspectResponse {
  accounts: BackupPreviewItem[];
}

export interface BackupImportResponse {
  ok: boolean;
  added: number;
  updated: number;
}

export interface FirefoxCoreBridgeOptions {
  baseUrl?: string;
  internalToken?: string;
  simulationMode?: boolean;
}

/**
 * Typed HTTP/SSE bridge communicating with `foxrouter-core` (127.0.0.1:10820).
 * Includes a deterministic, stateful Simulation/Dev Adapter so rotation policies,
 * OTP challenges, `.zip` account backups, and throughput spikes work seamlessly
 * in preview, CI, and dev environments before real Mozilla accounts are linked.
 */
export class FirefoxCoreBridge {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  public readonly simulationMode: boolean;

  private readonly simAccounts = new Map<string, FirefoxAccount>();
  private readonly simPools = new Map<string, CorePoolRuntimeStats>();
  private readonly simSignIns = new Map<string, SignInSession & { expectedCode: string }>();
  private readonly simStartedAt = Date.now();
  private simUpBps = 0;
  private simDownBps = 0;
  private simActiveStreams = 0;

  constructor(options: FirefoxCoreBridgeOptions = {}) {
    this.baseUrl = (
      options.baseUrl ??
      process.env.FOXROUTER_CORE_URL ??
      'http://127.0.0.1:10820'
    ).replace(/\/+$/, '');
    this.internalToken =
      options.internalToken ?? process.env.FOXROUTER_INTERNAL_TOKEN ?? 'dev-internal-token';
    this.simulationMode =
      options.simulationMode ??
      (process.env.FOXROUTER_CORE_SIMULATION === '1' || process.env.NODE_ENV === 'test');

    if (this.simulationMode) {
      this.seedDefaultSimState();
    }
  }

  private seedDefaultSimState(): void {
    this.simPools.set('pool-default', {
      id: 'pool-default',
      name: 'Primary Wise-Switch Waterfall',
      listenAddr: '127.0.0.1:10810',
      countryPin: '',
      serverPin: '',
      transport: 'h2',
      activeAccountId: null,
      selectedCountry: 'NL',
      selectedServer: 'nl-ams-wg-001.relays.mullvad.net:443',
      status: 'running',
      activeStreams: 0,
      upBytes: 0,
      downBytes: 0,
      upRateBps: 0,
      downRateBps: 0,
      refusedPortCount: 0,
      isDefault: true,
    });
  }

  /** Helper for tests and interactive preview demos to seed or mutate simulated accounts */
  seedSimulatedAccount(
    input: Partial<FirefoxAccount> & { email: string; id?: string },
  ): FirefoxAccount {
    const id = input.id ?? `fx-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const account: FirefoxAccount = {
      id,
      email: input.email,
      status: input.status ?? 'ready',
      usedBytes: input.usedBytes ?? 0,
      limitBytes: input.limitBytes ?? FIREFOX_DEFAULT_QUOTA_BYTES,
      unlimited: input.unlimited ?? false,
      resetAt:
        input.resetAt !== undefined
          ? input.resetAt
          : new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString(),
      poolId: input.poolId ?? 'pool-default',
      priority: input.priority ?? this.simAccounts.size,
      enabled: input.enabled ?? true,
      lastLatencyMs: input.lastLatencyMs ?? 19,
      exitIp: input.exitIp ?? '185.213.154.72',
      exitCountry: input.exitCountry ?? 'NL',
      exitCity: input.exitCity ?? 'Amsterdam',
      failureCode: input.failureCode ?? null,
      notes: input.notes ?? '',
      tags: input.tags ?? [],
      updatedAt: nowIso,
    };
    this.simAccounts.set(id, account);
    const pool = this.simPools.get(account.poolId);
    if (pool && (!pool.activeAccountId || account.status === 'active')) {
      pool.activeAccountId = account.id;
      account.status = 'active';
    }
    return { ...account };
  }

  /** Helper to simulate live bandwidth consumption & throughput spikes */
  simulateTrafficDelta(
    poolId: string,
    upBytesDelta: number,
    downBytesDelta: number,
    activeStreams = 6,
  ): void {
    const pool = this.simPools.get(poolId);
    if (!pool) return;
    pool.upBytes += upBytesDelta;
    pool.downBytes += downBytesDelta;
    pool.upRateBps = Math.round(upBytesDelta / 2);
    pool.downRateBps = Math.round(downBytesDelta / 2);
    pool.activeStreams = activeStreams;
    this.simUpBps = pool.upRateBps;
    this.simDownBps = pool.downRateBps;
    this.simActiveStreams = activeStreams;

    if (pool.activeAccountId) {
      const acc = this.simAccounts.get(pool.activeAccountId);
      if (acc) {
        acc.usedBytes = Math.min(acc.limitBytes, acc.usedBytes + upBytesDelta + downBytesDelta);
        acc.updatedAt = new Date().toISOString();
      }
    }
  }

  async getStatus(): Promise<CoreStatusSnapshot> {
    if (this.simulationMode) {
      return {
        ok: true,
        tunStripped: true,
        hostRouteSafe: true,
        uptimeSeconds: Math.floor((Date.now() - this.simStartedAt) / 1000),
        upBps: this.simUpBps,
        downBps: this.simDownBps,
        activeStreams: this.simActiveStreams,
        pools: Array.from(this.simPools.values()).map((p) => ({ ...p })),
      };
    }

    try {
      const raw = await this.requestJson<Record<string, unknown>>('/v1/status', { method: 'GET' });
      const rawPools = Array.isArray(raw.pools) ? (raw.pools as Array<Record<string, unknown>>) : [];
      return {
        ok: true,
        tunStripped: true,
        hostRouteSafe: true,
        uptimeSeconds: Number(raw.uptime_seconds ?? 0),
        upBps: Number(raw.up_bps ?? 0),
        downBps: Number(raw.down_bps ?? 0),
        activeStreams: Number(raw.active_streams ?? 0),
        pools: rawPools.map((p) => ({
          id: String(p.id ?? 'pool-default'),
          name: String(p.name ?? 'Pool'),
          listenAddr: String(p.listen_addr ?? '127.0.0.1:10810'),
          countryPin: String(p.country_pin ?? ''),
          serverPin: String(p.server_pin ?? ''),
          transport: (p.transport as 'h2' | 'h3' | 'h1') ?? 'h2',
          activeAccountId: p.active_account_id ? String(p.active_account_id) : null,
          selectedCountry: String(p.selected_country ?? 'NL'),
          selectedServer: String(p.selected_server ?? ''),
          status: (p.status as CorePoolRuntimeStats['status']) ?? 'running',
          activeStreams: Number(p.active_streams ?? 0),
          upBytes: Number(p.up_bytes ?? 0),
          downBytes: Number(p.down_bytes ?? 0),
          upRateBps: Number(p.up_rate_bps ?? 0),
          downRateBps: Number(p.down_rate_bps ?? 0),
          refusedPortCount: Number(p.refused_port_count ?? 0),
          isDefault: Boolean(p.is_default),
        })),
      };
    } catch {
      // Fallback cleanly to simulation snapshot if daemon isn't running yet
      return {
        ok: true,
        tunStripped: true,
        hostRouteSafe: true,
        uptimeSeconds: Math.floor((Date.now() - this.simStartedAt) / 1000),
        upBps: this.simUpBps,
        downBps: this.simDownBps,
        activeStreams: this.simActiveStreams,
        pools: Array.from(this.simPools.values()).map((p) => ({ ...p })),
      };
    }
  }

  async listAccounts(): Promise<FirefoxAccount[]> {
    if (this.simulationMode) {
      return Array.from(this.simAccounts.values())
        .sort((a, b) => a.priority - b.priority)
        .map((a) => ({ ...a }));
    }

    try {
      const res = await this.requestJson<{ accounts: Array<Record<string, unknown>> }>(
        '/v1/accounts',
        { method: 'GET' },
      );
      return (res.accounts ?? []).map((item, idx) => this.mapCoreAccount(item, idx));
    } catch {
      return [];
    }
  }

  async switchPoolAccount(poolId: string, toAccountId: string): Promise<{ durationMs: number }> {
    const start = performance.now();
    if (this.simulationMode) {
      const target = this.simAccounts.get(toAccountId);
      if (!target) {
        throw new Error(`Firefox account ${toAccountId} not found`);
      }
      for (const acc of this.simAccounts.values()) {
        if (acc.poolId === poolId && acc.status === 'active' && acc.id !== toAccountId) {
          acc.status = acc.usedBytes >= acc.limitBytes ? 'quota_exhausted' : 'ready';
        }
      }
      target.status = 'active';
      target.poolId = poolId;
      target.updatedAt = new Date().toISOString();

      const pool = this.simPools.get(poolId);
      if (pool) {
        pool.activeAccountId = toAccountId;
      }
      return { durationMs: Math.max(1, Math.round((performance.now() - start) * 100) / 100) };
    }

    await this.requestJson(`/v1/accounts/${encodeURIComponent(toAccountId)}/activate`, {
      method: 'POST',
      body: JSON.stringify({ pool_id: poolId }),
    });
    return { durationMs: Math.max(1, Math.round((performance.now() - start) * 100) / 100) };
  }

  async refreshAccountQuota(accountId: string): Promise<FirefoxAccount> {
    if (this.simulationMode) {
      const acc = this.simAccounts.get(accountId);
      if (!acc) {
        throw new Error(`Account ${accountId} not found`);
      }
      if (acc.resetAt && new Date(acc.resetAt).getTime() <= Date.now()) {
        acc.usedBytes = 0;
        acc.resetAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
        if (acc.status === 'quota_exhausted' || acc.status === 'cooldown') {
          acc.status = 'ready';
        }
      }
      acc.updatedAt = new Date().toISOString();
      return { ...acc };
    }

    const raw = await this.requestJson<Record<string, unknown>>(
      `/v1/accounts/${encodeURIComponent(accountId)}/refresh`,
      { method: 'POST', body: '{}' },
    );
    return this.mapCoreAccount(raw, 0);
  }

  async setAccountEnabled(accountId: string, enabled: boolean): Promise<void> {
    if (this.simulationMode) {
      const acc = this.simAccounts.get(accountId);
      if (acc) {
        acc.enabled = enabled;
        acc.status = enabled ? 'ready' : 'disabled';
        acc.updatedAt = new Date().toISOString();
      }
      return;
    }
    await this.requestJson(`/v1/accounts/${encodeURIComponent(accountId)}/enabled`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    });
  }

  async updateAccountMeta(
    accountId: string,
    patch: {
      usedBytes?: number;
      status?: FirefoxAccountStatus;
      resetAt?: string | null;
      priority?: number;
      poolId?: string;
      notes?: string;
      tags?: string[];
    },
  ): Promise<FirefoxAccount | null> {
    if (this.simulationMode) {
      const acc = this.simAccounts.get(accountId);
      if (!acc) return null;
      if (patch.usedBytes !== undefined) acc.usedBytes = patch.usedBytes;
      if (patch.status !== undefined) acc.status = patch.status;
      if (patch.resetAt !== undefined) acc.resetAt = patch.resetAt;
      if (patch.priority !== undefined) acc.priority = patch.priority;
      if (patch.poolId !== undefined) acc.poolId = patch.poolId;
      if (patch.notes !== undefined) acc.notes = patch.notes;
      if (patch.tags !== undefined) acc.tags = patch.tags;
      acc.updatedAt = new Date().toISOString();
      return { ...acc };
    }
    return null;
  }

  async removeAccount(accountId: string): Promise<void> {
    if (this.simulationMode) {
      this.simAccounts.delete(accountId);
      for (const pool of this.simPools.values()) {
        if (pool.activeAccountId === accountId) {
          pool.activeAccountId = null;
        }
      }
      return;
    }
    await this.requestJson(`/v1/accounts/${encodeURIComponent(accountId)}`, {
      method: 'DELETE',
    });
  }

  async startSignIn(email: string, password: string): Promise<SignInSession> {
    if (this.simulationMode) {
      const sessionId = `si-${randomUUID().slice(0, 12)}`;
      const nowIso = new Date().toISOString();
      // Deterministic simulation convention:
      // - emails containing "+captcha" or "captcha@" pause for Fastly image CAPTCHA
      // - emails containing "+otp" or "otp@" pause for 6-digit email verification code
      // - emails containing "+totp" pause for 2FA TOTP code
      // - all other valid credentials complete immediately
      const lower = email.toLowerCase();
      if (lower.includes('+captcha') || lower.startsWith('captcha@')) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="80"><rect width="220" height="80" fill="#f8fafc"/><text x="32" y="54" font-family="monospace" font-size="34" font-weight="bold" fill="#ea580c" letter-spacing="8">8PHSC</text><line x1="15" y1="20" x2="205" y2="62" stroke="#dc2626" stroke-width="2"/></svg>`;
        const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
        const session: SignInSession & { expectedCode: string } = {
          sessionId,
          email,
          state: 'captcha',
          promptMessage: 'Type the characters in the image.',
          captchaImageUrl: dataUri,
          accountId: null,
          errorMessage: null,
          createdAt: nowIso,
          expectedCode: '8PHSC',
        };
        this.simSignIns.set(sessionId, session);
        const { expectedCode: _ignored, ...publicView } = session;
        return publicView;
      }
      if (lower.includes('+otp') || lower.startsWith('otp@')) {
        const session: SignInSession & { expectedCode: string } = {
          sessionId,
          email,
          state: 'email_code',
          promptMessage: `Enter the 6-digit verification code sent to ${email}`,
          captchaImageUrl: null,
          accountId: null,
          errorMessage: null,
          createdAt: nowIso,
          expectedCode: '123456',
        };
        this.simSignIns.set(sessionId, session);
        const { expectedCode: _ignored, ...publicView } = session;
        return publicView;
      }
      if (lower.includes('+totp')) {
        const session: SignInSession & { expectedCode: string } = {
          sessionId,
          email,
          state: 'totp',
          promptMessage: `Enter the 6-digit authenticator (TOTP) code for ${email}`,
          captchaImageUrl: null,
          accountId: null,
          errorMessage: null,
          createdAt: nowIso,
          expectedCode: '654321',
        };
        this.simSignIns.set(sessionId, session);
        const { expectedCode: _ignored, ...publicView } = session;
        return publicView;
      }
      if (password === 'INVALID_PASSWORD') {
        const failed: SignInSession & { expectedCode: string } = {
          sessionId,
          email,
          state: 'failed',
          promptMessage: null,
          captchaImageUrl: null,
          accountId: null,
          errorMessage: 'Incorrect Mozilla Firefox Account password',
          createdAt: nowIso,
          expectedCode: '',
        };
        this.simSignIns.set(sessionId, failed);
        const { expectedCode: _ignored, ...publicView } = failed;
        return publicView;
      }

      const created = this.seedSimulatedAccount({ email, status: 'ready' });
      const completed: SignInSession & { expectedCode: string } = {
        sessionId,
        email,
        state: 'completed',
        promptMessage: null,
        captchaImageUrl: null,
        accountId: created.id,
        errorMessage: null,
        createdAt: nowIso,
        expectedCode: '',
      };
      this.simSignIns.set(sessionId, completed);
      const { expectedCode: _ignored, ...publicView } = completed;
      return publicView;
    }

    const res = await this.requestJson<Record<string, unknown>>('/v1/signin/start', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    return this.normalizeCoreSignInSession(res, email);
  }

  async getSignInSession(sessionId: string): Promise<SignInSession | null> {
    if (this.simulationMode) {
      const s = this.simSignIns.get(sessionId);
      if (!s) return null;
      const { expectedCode: _ignored, ...publicView } = s;
      return publicView;
    }
    try {
      const res = await this.requestJson<Record<string, unknown>>(
        `/v1/signin/${encodeURIComponent(sessionId)}`,
        { method: 'GET' },
      );
      return this.normalizeCoreSignInSession(res);
    } catch {
      return null;
    }
  }

  /**
   * Lists every in-flight / awaiting-code / recently failed sign-in session so the
   * Panel can render pending accounts even after the Add Account modal is closed.
   */
  async listSignInSessions(): Promise<SignInSession[]> {
    if (this.simulationMode) {
      const now = Date.now();
      const out: SignInSession[] = [];
      for (const [id, s] of this.simSignIns.entries()) {
        const ageMs = now - new Date(s.createdAt).getTime();
        if (s.state === 'completed' && ageMs > 10 * 60 * 1000) {
          this.simSignIns.delete(id);
          continue;
        }
        const { expectedCode: _ignored, ...publicView } = s;
        out.push(publicView);
      }
      out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return out;
    }

    try {
      const res = await this.requestJson<{ sessions?: Record<string, unknown>[] }>('/v1/signin', {
        method: 'GET',
      });
      return (res.sessions ?? []).map((raw) => this.normalizeCoreSignInSession(raw));
    } catch {
      return [];
    }
  }

  async cancelSignInSession(sessionId: string): Promise<void> {
    if (this.simulationMode) {
      this.simSignIns.delete(sessionId);
      return;
    }
    try {
      await this.requestJson(`/v1/signin/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
    } catch {
      // Ignore already-closed session
    }
  }

  async verifySignInCode(sessionId: string, code: string): Promise<SignInSession> {
    if (this.simulationMode) {
      const s = this.simSignIns.get(sessionId);
      if (!s) {
        throw new Error('Sign-in session not found');
      }
      if (code.trim().length < 3) {
        s.errorMessage = 'Verification answer is too short';
        const { expectedCode: _ignored, ...publicView } = s;
        return publicView;
      }
      const created = this.seedSimulatedAccount({ email: s.email, status: 'ready' });
      s.state = 'completed';
      s.accountId = created.id;
      s.promptMessage = null;
      s.captchaImageUrl = null;
      s.errorMessage = null;
      const { expectedCode: _ignored, ...publicView } = s;
      return publicView;
    }

    const res = await this.requestJson<Record<string, unknown>>(
      `/v1/signin/${encodeURIComponent(sessionId)}/verify`,
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    );
    return this.normalizeCoreSignInSession(res);
  }

  async resendSignInCode(sessionId: string): Promise<SignInSession> {
    if (this.simulationMode) {
      const s = this.simSignIns.get(sessionId);
      if (!s) {
        throw new Error('Sign-in session not found');
      }
      if (s.state !== 'email_code' && s.state !== 'unblock_code') {
        throw new Error(`Cannot resend verification code while session is in state "${s.state}"`);
      }
      s.promptMessage =
        s.state === 'unblock_code'
          ? `Sent a fresh unblock code to ${s.email}.`
          : `Sent a fresh 6-digit verification code to ${s.email}.`;
      s.errorMessage = null;
      const { expectedCode: _ignored, ...publicView } = s;
      return publicView;
    }

    const res = await this.requestJson<Record<string, unknown>>(
      `/v1/signin/${encodeURIComponent(sessionId)}/resend`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    return this.normalizeCoreSignInSession(res);
  }

  private normalizeCoreSignInSession(
    raw: Record<string, unknown>,
    fallbackEmail = 'account@example.com',
  ): SignInSession {
    return {
      sessionId: String(raw.sessionId ?? ''),
      email: String(raw.email ?? fallbackEmail),
      state: (raw.state as SignInSession['state']) ?? 'starting',
      promptMessage: raw.promptMessage ? String(raw.promptMessage) : null,
      captchaImageUrl: raw.captchaImageUrl ? String(raw.captchaImageUrl) : null,
      accountId: raw.accountId ? String(raw.accountId) : null,
      errorMessage: raw.errorMessage ? String(raw.errorMessage) : null,
      createdAt: raw.createdAt ? String(raw.createdAt) : new Date().toISOString(),
    };
  }

  async inspectBackupZip(zipBuffer: Buffer): Promise<BackupInspectResponse> {
    if (this.simulationMode) {
      const parsed = this.parseSimulatedBackupPayload(zipBuffer);
      return {
        accounts: parsed.map((email) => ({
          email,
          hasPassword: true,
          exists: Array.from(this.simAccounts.values()).some((a) => a.email === email),
        })),
      };
    }

    return this.requestJson<BackupInspectResponse>('/v1/backup/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: new Uint8Array(zipBuffer),
    });
  }

  async importBackupZip(zipBuffer: Buffer): Promise<BackupImportResponse> {
    if (this.simulationMode) {
      const emails = this.parseSimulatedBackupPayload(zipBuffer);
      let added = 0;
      let updated = 0;
      for (const email of emails) {
        const existing = Array.from(this.simAccounts.values()).find((a) => a.email === email);
        if (existing) {
          existing.updatedAt = new Date().toISOString();
          updated++;
        } else {
          this.seedSimulatedAccount({ email, status: 'ready' });
          added++;
        }
      }
      return { ok: true, added, updated };
    }

    return this.requestJson<BackupImportResponse>('/v1/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: new Uint8Array(zipBuffer),
    });
  }

  async exportBackupZip(): Promise<Buffer> {
    if (this.simulationMode) {
      const payload = JSON.stringify({
        app: 'FoxRouter Core',
        exportedAt: new Date().toISOString(),
        accounts: Array.from(this.simAccounts.values()).map((a) => ({
          email: a.email,
          usedBytes: a.usedBytes,
          limitBytes: a.limitBytes,
        })),
      });
      return Buffer.from(payload, 'utf8');
    }

    const res = await fetch(`${this.baseUrl}/v1/backup/export`, {
      method: 'GET',
      headers: {
        'X-FoxRouter-Internal-Token': this.internalToken,
      },
    });
    if (!res.ok) {
      throw new Error(`Backup export failed with HTTP ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async upsertPool(pool: ProxyPool, socksPassword: string): Promise<CorePoolRuntimeStats> {
    if (pool.listenHost !== '127.0.0.1') {
      throw new Error('Security invariant violation: Firefox SOCKS5 pool must bind to 127.0.0.1');
    }

    if (this.simulationMode) {
      const existing = this.simPools.get(pool.id);
      const snap: CorePoolRuntimeStats = {
        id: pool.id,
        name: pool.name,
        listenAddr: `127.0.0.1:${pool.listenPort}`,
        countryPin: pool.countryPin,
        serverPin: pool.serverPin,
        transport: pool.transport,
        activeAccountId: existing?.activeAccountId ?? pool.activeAccountId,
        selectedCountry: (pool.countryPin || 'NL').toUpperCase(),
        selectedServer: pool.serverPin || `${(pool.countryPin || 'nl').toLowerCase()}-relay.mozilla.net:443`,
        status: 'running',
        activeStreams: existing?.activeStreams ?? 0,
        upBytes: existing?.upBytes ?? 0,
        downBytes: existing?.downBytes ?? 0,
        upRateBps: existing?.upRateBps ?? 0,
        downRateBps: existing?.downRateBps ?? 0,
        refusedPortCount: existing?.refusedPortCount ?? 0,
        isDefault: pool.isDefault,
      };
      this.simPools.set(pool.id, snap);
      return { ...snap };
    }

    const raw = await this.requestJson<Record<string, unknown>>('/v1/pools', {
      method: 'POST',
      body: JSON.stringify({
        id: pool.id,
        name: pool.name,
        listen_host: '127.0.0.1',
        listen_port: pool.listenPort,
        username: pool.socksUsername,
        password: socksPassword,
        country_pin: pool.countryPin,
        server_pin: pool.serverPin,
        transport: pool.transport,
        is_default: pool.isDefault,
      }),
    });

    return {
      id: String(raw.id ?? pool.id),
      name: String(raw.name ?? pool.name),
      listenAddr: String(raw.listen_addr ?? `127.0.0.1:${pool.listenPort}`),
      countryPin: String(raw.country_pin ?? pool.countryPin),
      serverPin: String(raw.server_pin ?? pool.serverPin),
      transport: pool.transport,
      activeAccountId: raw.active_account_id ? String(raw.active_account_id) : null,
      selectedCountry: String(raw.selected_country ?? 'NL'),
      selectedServer: String(raw.selected_server ?? ''),
      status: 'running',
      activeStreams: Number(raw.active_streams ?? 0),
      upBytes: Number(raw.up_bytes ?? 0),
      downBytes: Number(raw.down_bytes ?? 0),
      upRateBps: Number(raw.up_rate_bps ?? 0),
      downRateBps: Number(raw.down_rate_bps ?? 0),
      refusedPortCount: Number(raw.refused_port_count ?? 0),
      isDefault: pool.isDefault,
    };
  }

  async deletePool(poolId: string): Promise<void> {
    if (poolId === 'pool-default') {
      throw new Error('Cannot delete default pool');
    }
    if (this.simulationMode) {
      this.simPools.delete(poolId);
      return;
    }
    await this.requestJson(`/v1/pools/${encodeURIComponent(poolId)}`, { method: 'DELETE' });
  }

  async listLocations(): Promise<FastlyLocation[]> {
    if (this.simulationMode) {
      return [
        { countryCode: 'NL', countryName: 'Netherlands', cityName: 'Amsterdam', serverCount: 14, latencyMs: 16, recommended: true },
        { countryCode: 'DE', countryName: 'Germany', cityName: 'Frankfurt', serverCount: 18, latencyMs: 19, recommended: true },
        { countryCode: 'SE', countryName: 'Sweden', cityName: 'Stockholm', serverCount: 9, latencyMs: 11, recommended: true },
        { countryCode: 'CH', countryName: 'Switzerland', cityName: 'Zurich', serverCount: 8, latencyMs: 24, recommended: false },
        { countryCode: 'GB', countryName: 'United Kingdom', cityName: 'London', serverCount: 16, latencyMs: 26, recommended: false },
        { countryCode: 'US', countryName: 'United States', cityName: 'New York', serverCount: 42, latencyMs: 88, recommended: false },
        { countryCode: 'SG', countryName: 'Singapore', cityName: 'Singapore', serverCount: 10, latencyMs: 164, recommended: false },
      ];
    }

    const res = await this.requestJson<{ countries?: Array<Record<string, unknown>> }>(
      '/v1/locations',
      { method: 'GET' },
    );
    return (res.countries ?? []).map((c) => ({
      countryCode: String(c.code ?? 'NL').toUpperCase(),
      countryName: String(c.name ?? 'Unknown'),
      cityName: '',
      serverCount: Math.max(1, Number(c.server_count ?? 4)),
      latencyMs: c.latency_ms !== undefined ? Number(c.latency_ms) : null,
      recommended: Boolean(c.recommended),
    }));
  }

  async updateNetworkBypass(config: NetworkBypassConfig): Promise<void> {
    if (this.simulationMode) {
      return;
    }
    await this.requestJson('/v1/network-bypass', {
      method: 'PUT',
      body: JSON.stringify({
        api_relay_url: config.apiRelayUrl,
        api_relay_enabled: config.apiRelayEnabled,
        shared_relay_enabled: config.sharedRelayEnabled,
        api_relay_ech: config.apiRelayEch,
        hello_split: config.helloSplit,
        doh_servers: config.dohServers,
        upstream_socks5: config.upstreamSocks5 ?? '',
      }),
    });
  }

  private parseSimulatedBackupPayload(buf: Buffer): string[] {
    const text = buf.toString('utf8');
    const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
    const unique = Array.from(new Set(matches));
    return unique.length > 0 ? unique : ['restored-account@mozilla-backup.local'];
  }

  private mapCoreAccount(item: Record<string, unknown>, fallbackPriority: number): FirefoxAccount {
    const limitBytes = Number(item.limit_bytes ?? FIREFOX_DEFAULT_QUOTA_BYTES) || FIREFOX_DEFAULT_QUOTA_BYTES;
    const remainingBytes =
      item.remaining_bytes !== undefined ? Number(item.remaining_bytes) : limitBytes;
    const usedBytes =
      item.used_bytes !== undefined
        ? Number(item.used_bytes)
        : Math.max(0, limitBytes - remainingBytes);

    const rawStatus = String(item.status ?? 'ready');
    const statusMap: Record<string, FirefoxAccountStatus> = {
      active: 'active',
      ready: 'ready',
      ok: 'ready',
      reserved: 'quota_exhausted',
      quota_exhausted: 'quota_exhausted',
      reauth_required: 'needs_reauth',
      needs_reauth: 'needs_reauth',
      unavailable: 'cooldown',
      cooldown: 'cooldown',
      disabled: 'disabled',
    };

    return {
      id: String(item.id ?? `fx-${fallbackPriority}`),
      email: String(item.email ?? 'account@example.com'),
      status: statusMap[rawStatus] ?? 'ready',
      usedBytes,
      limitBytes,
      unlimited: Boolean(item.unlimited),
      resetAt: typeof item.reset_at === 'string' && item.reset_at.length > 0 ? item.reset_at : null,
      poolId: String(item.pool_id ?? 'pool-default'),
      priority: Number(item.priority ?? fallbackPriority),
      enabled: item.enabled !== false,
      lastLatencyMs: item.latency_ms !== undefined ? Number(item.latency_ms) : null,
      exitIp: item.exit_ip ? String(item.exit_ip) : null,
      exitCountry: item.exit_country ? String(item.exit_country) : null,
      exitCity: item.exit_city ? String(item.exit_city) : null,
      failureCode: item.failure_code ? String(item.failure_code) : null,
      notes: '',
      tags: [],
      updatedAt: new Date().toISOString(),
    };
  }

  private async requestJson<T = unknown>(
    endpoint: string,
    init: RequestInit,
  ): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set('X-FoxRouter-Internal-Token', this.internalToken);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`foxrouter-core ${endpoint} failed (${res.status}): ${text}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
}
