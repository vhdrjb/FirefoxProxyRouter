import { randomUUID } from 'node:crypto';
import {
  StreamSecurity,
  StreamTransport,
  V2RayClient,
  V2RayInbound,
  V2RayInboundSchema,
  V2RayProtocol,
} from '@foxrouter/shared';
import {
  buildRealitySettings,
  defaultTlsSettings,
  generateUniqueInboundTag,
  generateX25519KeyPair,
  inboundTransportBits,
  randomHexShortId,
  normalizeStreamNetworkKey,
  randomLowerAndNum,
  randomUUIDv4,
  validateClientEmail,
  validateClientSubId,
} from '../engine/xui-create.js';

export interface ThreeXUiBridgeOptions {
  baseUrl?: string;
  username?: string;
  password?: string;
  simulationMode?: boolean;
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

export interface CreateInboundInput {
  remark: string;
  listen?: string;
  port: number;
  protocol: V2RayProtocol;
  transport?: StreamTransport;
  security?: StreamSecurity;
  path?: string;
  serviceName?: string;
  sni?: string;
  realityPublicKey?: string;
  /** Server-side only; generated on the server when absent (never accepted from the browser flow). */
  realityPrivateKey?: string;
  realityShortId?: string;
  realityShortIds?: string[];
  fingerprint?: string;
  spiderX?: string;
  realityDest?: string;
  targetPoolId?: string;
  totalBytes?: number;
  expiryTime?: number;
  enable?: boolean;
  rawSettingsJson?: string;
  rawStreamSettingsJson?: string;
  rawSniffingJson?: string;
  clients?: Array<Partial<V2RayClient> & { email: string }>;
}

/** Stable control-plane contract shared by native engine adapters and test doubles. */
export interface InboundEngineBridge {
  readonly simulationMode: boolean;
  validateInboundProtocol?(protocol: V2RayProtocol): void;
  validateInbound?(inbound: V2RayInbound): void;
  start?(): Promise<void>;
  close?(): Promise<void>;
  listInbounds(): Promise<V2RayInbound[]>;
  getInbound(id: number): Promise<V2RayInbound | null>;
  diagnoseInbound?(id: number): Promise<InboundDiagnosticsResult | null>;
  addInbound(input: CreateInboundInput): Promise<V2RayInbound>;
  updateInbound(id: number, patch: Partial<Omit<V2RayInbound, 'id'>>): Promise<V2RayInbound>;
  deleteInbound(id: number): Promise<void>;
  addClient(inboundId: number, input: Partial<V2RayClient> & { email: string }): Promise<V2RayClient>;
  updateClient(inboundId: number, clientId: string, patch: Partial<V2RayClient>): Promise<V2RayClient>;
  deleteClient(inboundId: number, clientId: string): Promise<void>;
  resetClientTraffic(inboundId: number, email: string): Promise<void>;
  getOnlineClients(): Promise<string[]>;
  collectClientTraffic?(): Promise<void>;
  getXrayTemplate(): Promise<string>;
  updateXrayTemplate(templateJson: string, restartAfter?: boolean): Promise<void>;
  restartXray(): Promise<void>;
  exposeLegacyLoopbackInbounds(): Promise<number>;
  seedOrReplaceInbound(inbound: V2RayInbound): V2RayInbound;
}

/**
 * Legacy adapter for headless `3x-ui` (`127.0.0.1:2053`).
 * Handles session cookie login/re-login, inbound & client CRUD, Xray template
 * synchronization, and provides a stateful local Dev/Preview adapter when
 * `3x-ui` is not running on the local machine.
 */
export class ThreeXUiBridge implements InboundEngineBridge {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  public readonly simulationMode: boolean;

  private sessionCookie: string | null = null;
  private readonly simInbounds = new Map<number, V2RayInbound>();
  private nextInboundId = 1;
  private simXrayTemplateJson = '{}';
  private simRestartCount = 0;

  constructor(options: ThreeXUiBridgeOptions = {}) {
    this.baseUrl = (
      options.baseUrl ??
      process.env.THREEXUI_API_URL ??
      'http://127.0.0.1:2053'
    ).replace(/\/+$/, '');
    this.username = options.username ?? process.env.THREEXUI_USERNAME ?? 'admin';
    this.password = options.password ?? process.env.THREEXUI_PASSWORD ?? 'admin';
    this.simulationMode =
      options.simulationMode ??
      (process.env.THREEXUI_SIMULATION === '1' || process.env.NODE_ENV === 'test');
  }

  getRestartCount(): number {
    return this.simRestartCount;
  }

  async listInbounds(): Promise<V2RayInbound[]> {
    if (this.simulationMode) {
      return Array.from(this.simInbounds.values())
        .sort((a, b) => a.id - b.id)
        .map((inb) => structuredClone(inb));
    }

    try {
      const res = await this.request3xUi<{ obj?: Array<Record<string, unknown>> }>(
        '/panel/api/inbounds/list',
        { method: 'GET' },
      );
      return (res.obj ?? []).map((raw) => this.map3xUiInbound(raw));
    } catch {
      return [];
    }
  }

  async getInbound(id: number): Promise<V2RayInbound | null> {
    const all = await this.listInbounds();
    return all.find((i) => i.id === id) ?? null;
  }

  async addInbound(input: CreateInboundInput): Promise<V2RayInbound> {
    const id = this.nextInboundId++;
    const transport: StreamTransport = input.transport ?? 'tcp';
    const security: StreamSecurity = input.security ?? 'none';
    const path = input.path ?? '/';
    const sni = input.sni ?? (security === 'reality' ? 'www.microsoft.com' : '');
    const rawStreamInput = input.rawStreamSettingsJson
      ? normalizeStreamNetworkKey(input.rawStreamSettingsJson)
      : undefined;

    // --- 3x-ui client creation semantics: valid + globally unique email,
    // server-minted UUID and 16-char lowercase subIds. ---
    const knownEmails = new Set<string>();
    const knownSubIds = new Set<string>();
    for (const existing of this.simInbounds.values()) {
      for (const existingClient of existing.clients) {
        knownEmails.add(existingClient.email);
        knownSubIds.add(existingClient.subId);
      }
    }
    const freshSubId = (): string => {
      for (;;) {
        const candidate = randomLowerAndNum(16);
        if (!knownSubIds.has(candidate)) {
          knownSubIds.add(candidate);
          return candidate;
        }
      }
    };
    const builtClients: V2RayClient[] = (input.clients ?? []).map((c) => {
      const emailError = validateClientEmail(c.email);
      if (emailError) throw new Error(emailError);
      if (knownEmails.has(c.email)) {
        throw new Error(`Duplicate email: ${c.email}`);
      }
      knownEmails.add(c.email);
      const clientId = c.id ?? randomUUIDv4();
      const subId = c.subId ?? freshSubId();
      const subIdError = validateClientSubId(subId);
      if (subIdError) throw new Error(subIdError);
      if (c.subId !== undefined && !knownSubIds.has(subId)) {
        knownSubIds.add(subId);
      }
      return {
        id: clientId,
        inboundId: id,
        email: c.email,
        secret: c.secret ?? clientId,
        flow: c.flow ?? '',
        subId,
        tgId: c.tgId ?? '',
        upBytes: c.upBytes ?? 0,
        downBytes: c.downBytes ?? 0,
        totalBytes: c.totalBytes ?? 0,
        expiryTime: c.expiryTime ?? 0,
        limitIp: c.limitIp ?? 0,
        resetDays: c.resetDays ?? 0,
        enable: c.enable ?? true,
        online: c.online ?? false,
      };
    });

    // --- 3x-ui REALITY semantics: consistent server-side keypair when absent. ---
    let realityPublicKey = input.realityPublicKey ?? '';
    let realityPrivateKey = input.realityPrivateKey ?? '';
    let realityShortIds = (input.realityShortIds ?? []).filter((value) => value.trim() !== '');
    if (input.realityShortId && realityShortIds.length === 0) realityShortIds = [input.realityShortId];
    const providedStream = rawStreamInput
      ? (() => {
          try {
            const parsed: unknown = JSON.parse(rawStreamInput);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : null;
          } catch {
            return null;
          }
        })()
      : null;
    if (providedStream && !realityPublicKey) {
      const rs = (providedStream.realitySettings ?? {}) as Record<string, unknown>;
      const inner = (rs.settings ?? {}) as Record<string, unknown>;
      realityPublicKey = String(inner.publicKey ?? rs.publicKey ?? '');
      const sidList = Array.isArray(rs.shortIds) ? rs.shortIds.map(String).filter(Boolean) : [];
      if (realityShortIds.length === 0 && sidList[0]) realityShortIds = [sidList[0]];
    }
    if (security === 'reality' && !providedStream && (!realityPrivateKey || !realityPublicKey)) {
      const pair = generateX25519KeyPair();
      realityPrivateKey = pair.privateKey;
      realityPublicKey = pair.publicKey;
    }
    if (security === 'reality' && realityShortIds.length === 0) {
      realityShortIds = [randomHexShortId(4)];
    }
    const realityShortId = realityShortIds[0] ?? '';
    const realityDest =
      input.realityDest ?? (security === 'reality' ? `${sni || 'www.microsoft.com'}:443` : '');

    const streamForBits = providedStream ?? { network: transport, security };
    let settingsForBits: Record<string, unknown> = {};
    try {
      const parsed: unknown = input.rawSettingsJson ? JSON.parse(input.rawSettingsJson) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settingsForBits = parsed as Record<string, unknown>;
      }
    } catch {
      settingsForBits = {};
    }
    const bits = inboundTransportBits(input.protocol, streamForBits, settingsForBits);
    const tagTaken = new Set(Array.from(this.simInbounds.values()).map((inbound) => inbound.tag));
    const tag = generateUniqueInboundTag(input.port, bits, (candidate) => tagTaken.has(candidate));

    const settingsJson =
      input.rawSettingsJson ??
      JSON.stringify({
        clients: builtClients.map((c) => ({
          id: c.id,
          password: c.secret,
          email: c.email,
          flow: c.flow,
          subId: c.subId,
          totalGB: c.totalBytes,
          expiryTime: c.expiryTime,
          limitIp: c.limitIp,
          enable: c.enable,
        })),
        decryption: 'none',
      });

    const streamSettingsJson =
      rawStreamInput ??
      JSON.stringify({
        network: transport,
        security,
        ...(transport === 'ws' ? { wsSettings: { path } } : {}),
        ...(transport === 'xhttp' ? { xhttpSettings: { path, mode: 'auto' } } : {}),
        ...(transport === 'httpupgrade' ? { httpupgradeSettings: { path } } : {}),
        ...(transport === 'grpc'
          ? { grpcSettings: { serviceName: input.serviceName || 'grpc' } }
          : {}),
        ...(security === 'tls'
          ? { tlsSettings: { ...defaultTlsSettings(), serverName: sni } }
          : {}),
        ...(security === 'reality'
          ? {
              realitySettings: buildRealitySettings({
                sni: sni || 'www.microsoft.com',
                target: realityDest,
                shortIds: realityShortIds,
                privateKey: realityPrivateKey,
                publicKey: realityPublicKey,
                fingerprint: input.fingerprint ?? 'chrome',
                spiderX: input.spiderX ?? '/',
              }),
            }
          : {}),
      });

    const inbound = V2RayInboundSchema.parse({
      id,
      remark: input.remark,
      tag,
      enable: input.enable ?? true,
      listen: input.listen ?? '0.0.0.0',
      port: input.port,
      protocol: input.protocol,
      transport,
      security,
      path,
      serviceName: input.serviceName ?? '',
      sni,
      realityPublicKey,
      realityShortId,
      realityDest,
      targetPoolId: input.targetPoolId ?? 'pool-default',
      upBytes: 0,
      downBytes: 0,
      totalBytes: input.totalBytes ?? 0,
      expiryTime: input.expiryTime ?? 0,
      clients: builtClients,
      rawSettingsJson: settingsJson,
      rawStreamSettingsJson: streamSettingsJson,
      rawSniffingJson:
        input.rawSniffingJson ??
        '{"enabled":true,"destOverride":["http","tls","quic","fakedns"]}',
    });

    if (this.simulationMode) {
      this.simInbounds.set(inbound.id, inbound);
      return structuredClone(inbound);
    }

    const res = await this.request3xUi<{ obj?: Record<string, unknown> }>(
      '/panel/api/inbounds/add',
      {
        method: 'POST',
        body: JSON.stringify({
          up: 0,
          down: 0,
          total: inbound.totalBytes,
          remark: inbound.remark,
          enable: inbound.enable,
          expiryTime: inbound.expiryTime,
          listen: inbound.listen,
          port: inbound.port,
          protocol: inbound.protocol,
          settings: inbound.rawSettingsJson,
          streamSettings: inbound.rawStreamSettingsJson,
          sniffing: inbound.rawSniffingJson,
        }),
      },
    );

    if (res.obj) {
      return this.map3xUiInbound(res.obj);
    }
    return inbound;
  }

  async updateInbound(
    id: number,
    patch: Partial<Omit<V2RayInbound, 'id'>>,
  ): Promise<V2RayInbound> {
    if (this.simulationMode) {
      const existing = this.simInbounds.get(id);
      if (!existing) {
        throw new Error(`Inbound ${id} not found`);
      }
      const updated = V2RayInboundSchema.parse({
        ...existing,
        ...patch,
        id,
      });
      this.simInbounds.set(id, updated);
      return structuredClone(updated);
    }

    const current = await this.getInbound(id);
    if (!current) {
      throw new Error(`Inbound ${id} not found`);
    }
    const merged = V2RayInboundSchema.parse({ ...current, ...patch, id });
    await this.request3xUi(`/panel/api/inbounds/update/${id}`, {
      method: 'POST',
      body: JSON.stringify({
        up: merged.upBytes,
        down: merged.downBytes,
        total: merged.totalBytes,
        remark: merged.remark,
        enable: merged.enable,
        expiryTime: merged.expiryTime,
        listen: merged.listen,
        port: merged.port,
        protocol: merged.protocol,
        settings: merged.rawSettingsJson,
        streamSettings: merged.rawStreamSettingsJson,
        sniffing: merged.rawSniffingJson,
      }),
    });
    return merged;
  }

  async deleteInbound(id: number): Promise<void> {
    if (this.simulationMode) {
      this.simInbounds.delete(id);
      return;
    }
    await this.request3xUi(`/panel/api/inbounds/del/${id}`, { method: 'POST' });
  }

  async addClient(
    inboundId: number,
    input: Partial<V2RayClient> & { email: string },
  ): Promise<V2RayClient> {
    // 3x-ui client creation semantics: valid email, server-minted UUID and
    // 16-char lowercase subId.
    const emailError = validateClientEmail(input.email);
    if (emailError) throw new Error(emailError);
    if (this.simulationMode) {
      for (const existing of this.simInbounds.values()) {
        for (const existingClient of existing.clients) {
          if (existingClient.email === input.email) {
            throw new Error(`Duplicate email: ${input.email}`);
          }
        }
      }
    }
    const usedSubIds = new Set<string>();
    if (this.simulationMode) {
      for (const existing of this.simInbounds.values()) {
        for (const existingClient of existing.clients) usedSubIds.add(existingClient.subId);
      }
    }
    const clientId = input.id ?? randomUUIDv4();
    let subId = input.subId;
    if (!subId) {
      do {
        subId = randomLowerAndNum(16);
      } while (usedSubIds.has(subId));
    }
    const subIdError = validateClientSubId(subId);
    if (subIdError) throw new Error(subIdError);
    if (input.subId !== undefined && usedSubIds.has(subId)) {
      throw new Error(`subId already in use: ${subId}`);
    }
    const client: V2RayClient = {
      id: clientId,
      inboundId,
      email: input.email,
      secret: input.secret ?? clientId,
      flow: input.flow ?? '',
      subId,
      tgId: input.tgId ?? '',
      upBytes: input.upBytes ?? 0,
      downBytes: input.downBytes ?? 0,
      totalBytes: input.totalBytes ?? 0,
      expiryTime: input.expiryTime ?? 0,
      limitIp: input.limitIp ?? 0,
      resetDays: input.resetDays ?? 0,
      enable: input.enable ?? true,
      online: input.online ?? false,
    };

    if (this.simulationMode) {
      const inb = this.simInbounds.get(inboundId);
      if (!inb) {
        throw new Error(`Inbound ${inboundId} not found`);
      }
      inb.clients.push(client);
      return structuredClone(client);
    }

    await this.request3xUi('/panel/api/inbounds/addClient', {
      method: 'POST',
      body: JSON.stringify({
        id: inboundId,
        settings: JSON.stringify({
          clients: [
            {
              id: client.id,
              password: client.secret,
              email: client.email,
              flow: client.flow,
              subId: client.subId,
              totalGB: client.totalBytes,
              expiryTime: client.expiryTime,
              limitIp: client.limitIp,
              enable: client.enable,
            },
          ],
        }),
      }),
    });
    return client;
  }

  async updateClient(
    inboundId: number,
    clientId: string,
    patch: Partial<V2RayClient>,
  ): Promise<V2RayClient> {
    if (this.simulationMode) {
      const inb = this.simInbounds.get(inboundId);
      if (!inb) throw new Error(`Inbound ${inboundId} not found`);
      const idx = inb.clients.findIndex((c) => c.id === clientId);
      if (idx === -1) throw new Error(`Client ${clientId} not found`);
      const merged: V2RayClient = {
        ...inb.clients[idx]!,
        ...patch,
        id: clientId,
        inboundId,
      };
      inb.clients[idx] = merged;
      return structuredClone(merged);
    }

    const inb = await this.getInbound(inboundId);
    const existing = inb?.clients.find((c) => c.id === clientId);
    if (!existing) throw new Error(`Client ${clientId} not found`);
    const merged: V2RayClient = { ...existing, ...patch, id: clientId, inboundId };

    await this.request3xUi(`/panel/api/inbounds/updateClient/${encodeURIComponent(clientId)}`, {
      method: 'POST',
      body: JSON.stringify({
        id: inboundId,
        settings: JSON.stringify({
          clients: [
            {
              id: merged.id,
              password: merged.secret,
              email: merged.email,
              flow: merged.flow,
              subId: merged.subId,
              totalGB: merged.totalBytes,
              expiryTime: merged.expiryTime,
              limitIp: merged.limitIp,
              enable: merged.enable,
            },
          ],
        }),
      }),
    });
    return merged;
  }

  async deleteClient(inboundId: number, clientId: string): Promise<void> {
    if (this.simulationMode) {
      const inb = this.simInbounds.get(inboundId);
      if (inb) {
        inb.clients = inb.clients.filter((c) => c.id !== clientId);
      }
      return;
    }
    await this.request3xUi(
      `/panel/api/inbounds/${inboundId}/delClient/${encodeURIComponent(clientId)}`,
      { method: 'POST' },
    );
  }

  async resetClientTraffic(inboundId: number, email: string): Promise<void> {
    if (this.simulationMode) {
      const inb = this.simInbounds.get(inboundId);
      const cli = inb?.clients.find((c) => c.email === email);
      if (cli) {
        cli.upBytes = 0;
        cli.downBytes = 0;
      }
      return;
    }
    await this.request3xUi(
      `/panel/api/inbounds/${inboundId}/resetClientTraffic/${encodeURIComponent(email)}`,
      { method: 'POST' },
    );
  }

  async getOnlineClients(): Promise<string[]> {
    if (this.simulationMode) {
      const emails: string[] = [];
      for (const inb of this.simInbounds.values()) {
        for (const c of inb.clients) {
          if (c.online) emails.push(c.email);
        }
      }
      return emails;
    }
    try {
      const res = await this.request3xUi<{ obj?: string[] }>('/panel/api/inbounds/onlines', {
        method: 'POST',
      });
      return res.obj ?? [];
    } catch {
      return [];
    }
  }

  async getXrayTemplate(): Promise<string> {
    if (this.simulationMode) {
      return this.simXrayTemplateJson;
    }
    const res = await this.request3xUi<{ obj?: string }>('/panel/xray/', {
      method: 'POST',
    });
    return res.obj ?? '{}';
  }

  async updateXrayTemplate(templateJson: string, restartAfter = true): Promise<void> {
    if (this.simulationMode) {
      this.simXrayTemplateJson = templateJson;
      if (restartAfter) {
        this.simRestartCount++;
      }
      return;
    }

    await this.request3xUi('/panel/xray/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ xraySetting: templateJson }).toString(),
    });
    if (restartAfter) {
      await this.restartXray();
    }
  }

  async restartXray(): Promise<void> {
    if (this.simulationMode) {
      this.simRestartCount++;
      return;
    }
    await this.request3xUi('/panel/api/server/restartXrayService', { method: 'POST' });
  }

  /** Move legacy Tunnel-mode inbounds from loopback to public binding for direct DNS/IP service. */
  async exposeLegacyLoopbackInbounds(): Promise<number> {
    const inbounds = await this.listInbounds();
    let changed = 0;
    for (const inbound of inbounds) {
      if (inbound.listen !== '127.0.0.1' && inbound.listen !== 'localhost') continue;
      await this.updateInbound(inbound.id, { listen: '0.0.0.0' });
      changed++;
    }
    return changed;
  }

  /** Helper for Phase 4 SQLite Importer & tests to replace or merge full inbound objects */
  seedOrReplaceInbound(inbound: V2RayInbound): V2RayInbound {
    const parsed = V2RayInboundSchema.parse(inbound);
    this.simInbounds.set(parsed.id, parsed);
    if (parsed.id >= this.nextInboundId) {
      this.nextInboundId = parsed.id + 1;
    }
    return structuredClone(parsed);
  }

  private async login(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    if (!res.ok) {
      throw new Error(`3x-ui authentication failed with HTTP ${res.status}`);
    }
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.sessionCookie = setCookie.split(';')[0] ?? null;
    }
  }

  private async request3xUi<T = unknown>(
    endpoint: string,
    init: RequestInit,
    retried = false,
  ): Promise<T> {
    if (!this.sessionCookie) {
      await this.login();
    }
    const headers = new Headers(init.headers ?? {});
    if (this.sessionCookie) {
      headers.set('Cookie', this.sessionCookie);
    }
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers,
    });
    if ((res.status === 401 || res.status === 403 || res.redirected) && !retried) {
      this.sessionCookie = null;
      await this.login();
      return this.request3xUi<T>(endpoint, init, true);
    }
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`3x-ui ${endpoint} failed (${res.status}): ${txt}`);
    }
    return (await res.json()) as T;
  }

  private map3xUiInbound(raw: Record<string, unknown>): V2RayInbound {
    const id = Number(raw.id ?? 1);
    const settingsStr = typeof raw.settings === 'string' ? raw.settings : '{}';
    const streamStr = typeof raw.streamSettings === 'string' ? raw.streamSettings : '{}';
    const sniffingStr = typeof raw.sniffing === 'string' ? raw.sniffing : '{}';

    let parsedSettings: Record<string, unknown> = {};
    let parsedStream: Record<string, unknown> = {};
    try {
      parsedSettings = JSON.parse(settingsStr) as Record<string, unknown>;
    } catch {
      parsedSettings = {};
    }
    try {
      parsedStream = JSON.parse(streamStr) as Record<string, unknown>;
    } catch {
      parsedStream = {};
    }

    const statsByEmail = new Map<string, { up: number; down: number; total: number; expiryTime: number; enable: boolean }>();
    if (Array.isArray(raw.clientStats)) {
      for (const st of raw.clientStats as Array<Record<string, unknown>>) {
        const em = String(st.email ?? '');
        if (em) {
          statsByEmail.set(em, {
            up: Number(st.up ?? 0),
            down: Number(st.down ?? 0),
            total: Number(st.total ?? 0),
            expiryTime: Number(st.expiryTime ?? 0),
            enable: st.enable !== false,
          });
        }
      }
    }

    const rawClients = Array.isArray(parsedSettings.clients)
      ? (parsedSettings.clients as Array<Record<string, unknown>>)
      : [];

    const clients: V2RayClient[] = rawClients.map((c) => {
      const email = String(c.email ?? `user-${randomUUID().slice(0, 6)}`);
      const cid = String(c.id ?? c.password ?? randomUUID());
      const secret = String(c.id ?? c.password ?? cid);
      const st = statsByEmail.get(email);
      return {
        id: cid,
        inboundId: id,
        email,
        secret,
        flow: String(c.flow ?? ''),
        subId: String(c.subId ?? email),
        tgId: String(c.tgId ?? ''),
        upBytes: st?.up ?? 0,
        downBytes: st?.down ?? 0,
        totalBytes: Number(c.totalGB ?? st?.total ?? 0),
        expiryTime: Number(c.expiryTime ?? st?.expiryTime ?? 0),
        limitIp: Number(c.limitIp ?? 0),
        resetDays: Number(c.reset ?? 0),
        enable: c.enable !== false && (st ? st.enable : true),
        online: false,
      };
    });

    const network = (parsedStream.network as StreamTransport) ?? 'tcp';
    const security = (parsedStream.security as StreamSecurity) ?? 'none';

    const wsSettings = parsedStream.wsSettings as Record<string, unknown> | undefined;
    const xhttpSettings = parsedStream.xhttpSettings as Record<string, unknown> | undefined;
    const httpupgradeSettings = parsedStream.httpupgradeSettings as Record<string, unknown> | undefined;
    const grpcSettings = parsedStream.grpcSettings as Record<string, unknown> | undefined;
    const tlsSettings = parsedStream.tlsSettings as Record<string, unknown> | undefined;
    const realitySettings = parsedStream.realitySettings as Record<string, unknown> | undefined;
    const realityInner = realitySettings?.settings as Record<string, unknown> | undefined;

    const path = String(
      wsSettings?.path ?? xhttpSettings?.path ?? httpupgradeSettings?.path ?? '/',
    );
    const serviceName = String(grpcSettings?.serviceName ?? '');
    const serverNames = Array.isArray(realitySettings?.serverNames)
      ? (realitySettings.serverNames as string[])
      : [];
    const shortIds = Array.isArray(realitySettings?.shortIds)
      ? (realitySettings.shortIds as string[])
      : [];

    return V2RayInboundSchema.parse({
      id,
      remark: String(raw.remark ?? `Inbound ${id}`),
      tag: String(raw.tag ?? `inbound-${raw.port ?? id}`),
      enable: raw.enable !== false,
      listen: String(raw.listen || '0.0.0.0'),
      port: Number(raw.port ?? 443),
      protocol: (raw.protocol as V2RayProtocol) ?? 'vless',
      transport: network,
      security,
      path,
      serviceName,
      sni: String(tlsSettings?.serverName ?? serverNames[0] ?? ''),
      realityPublicKey: String(realityInner?.publicKey ?? ''),
      realityShortId: String(shortIds[0] ?? ''),
      realityDest: String(realitySettings?.dest ?? ''),
      targetPoolId: 'pool-default',
      upBytes: Number(raw.up ?? 0),
      downBytes: Number(raw.down ?? 0),
      totalBytes: Number(raw.total ?? 0),
      expiryTime: Number(raw.expiryTime ?? 0),
      clients,
      rawSettingsJson: settingsStr,
      rawStreamSettingsJson: streamStr,
      rawSniffingJson: sniffingStr,
    });
  }
}
