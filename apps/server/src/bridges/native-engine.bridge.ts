import type {
  StreamSecurity,
  StreamTransport,
  V2RayClient,
  V2RayInbound,
  V2RayProtocol,
} from '@foxrouter/shared';
import { V2RayInboundSchema } from '@foxrouter/shared';
import {
  buildRealitySettings,
  defaultTlsSettings,
  fillStreamDefaults,
  generateUniqueInboundTag,
  generateX25519KeyPair,
  inboundTransportBits,
  randomHexShortId,
  randomLowerAndNum,
  normalizeStreamNetworkKey,
  randomUUIDv4,
  validateClientEmail,
  validateClientSubId,
} from '../engine/xui-create.js';
import type {
  CreateInboundInput,
  InboundDiagnosticsResult,
  InboundEngineBridge,
} from './threexui.bridge.js';
import { NativeEngineStore } from '../engine/native-engine-store.js';
import { engineForProtocol, partitionInboundsByEngine, type ProtocolEngineId } from '../engine/protocol-engines.js';
import { compileSingBoxRuntimeConfig, type SingBoxRuntimeConfig } from '../engine/singbox-config-compiler.js';
import { compileXrayRuntimeConfig, type XrayRuntimeConfig } from '../engine/xray-config-compiler.js';
import type { CompiledXrayTemplate } from '../engine/xray-routing-compiler.js';

export interface NativeEngineConfigs {
  xray: XrayRuntimeConfig;
  singBox: SingBoxRuntimeConfig;
}

/** The process supervisor is separate from persistence/config translation. */
export interface ClientTrafficDelta {
  email: string;
  upBytes: number;
  downBytes: number;
}

export interface NativeEngineRuntime {
  apply(configs: NativeEngineConfigs, restart: boolean): Promise<void>;
  restart(configs: NativeEngineConfigs): Promise<void>;
  stop(): Promise<void>;
  getOnlineClients(): Promise<string[]>;
  diagnose?(engine: 'xray' | 'sing-box', listen: string, port: number, transport: StreamTransport): Promise<{
    processRunning: boolean;
    probe: InboundDiagnosticsResult['probe'];
    logs: string;
  }>;
  getClientTrafficDeltas?(): Promise<ClientTrafficDelta[]>;
}

export interface NativeEngineBridgeOptions {
  dataDir: string;
  runtime?: NativeEngineRuntime;
  simulationMode?: boolean;
}

const IMPLEMENTED_ENGINES = new Set<ProtocolEngineId>(['xray', 'sing-box']);

function safeParseJsonLoose(raw: string | undefined | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Native FoxRouter inbound control plane. It owns a private local state file and
 * compiles the supported protocol groups directly into Xray and sing-box configs;
 * no 3x-ui HTTP API or x-ui.db is required at runtime.
 */
export class NativeEngineBridge implements InboundEngineBridge {
  public readonly simulationMode: boolean;
  private readonly store: NativeEngineStore;
  private readonly runtime?: NativeEngineRuntime;
  private restartCount = 0;
  private appliedClientKeys = new Set<string>();
  private currentOnlineEmails: string[] = [];

  constructor(options: NativeEngineBridgeOptions) {
    this.store = new NativeEngineStore(options.dataDir);
    this.runtime = options.runtime;
    this.simulationMode = options.simulationMode ?? process.env.NODE_ENV === 'test';
    if (!this.simulationMode && !this.runtime) {
      throw new Error('Native engine runtime is required outside simulation mode');
    }
  }

  getRestartCount(): number {
    return this.restartCount;
  }

  async start(): Promise<void> {
    if (this.simulationMode) return;
    const template = this.store.getXrayTemplate();
    if (template === '{}') return;
    await this.runtime!.restart(this.compile(template));
    this.appliedClientKeys = this.activeClientKeys(this.store.listInbounds());
  }

  async close(): Promise<void> {
    if (!this.simulationMode) await this.runtime!.stop();
  }

  async listInbounds(): Promise<V2RayInbound[]> {
    return this.store.listInbounds();
  }

  async getInbound(id: number): Promise<V2RayInbound | null> {
    return this.store.getInbound(id);
  }

  async diagnoseInbound(id: number): Promise<InboundDiagnosticsResult | null> {
    const inbound = await this.getInbound(id);
    if (!inbound) return null;
    const engine = engineForProtocol(inbound.protocol);
    if (engine !== 'xray' && engine !== 'sing-box') {
      return {
        available: false,
        inboundId: id,
        engine,
        checkedAt: new Date().toISOString(),
        processRunning: null,
        probe: {
          supported: false,
          kind: 'none',
          endpoint: null,
          ok: null,
          error: null,
          note: 'This protocol does not have a supported native runtime to probe.',
        },
        logs: '',
        reason: 'No native runtime is assigned to this protocol.',
      };
    }
    if (this.simulationMode || !this.runtime?.diagnose) {
      return {
        available: false,
        inboundId: id,
        engine,
        checkedAt: new Date().toISOString(),
        processRunning: null,
        probe: {
          supported: false,
          kind: 'none',
          endpoint: null,
          ok: null,
          error: null,
          note: 'Runtime diagnostics are unavailable in this mode.',
        },
        logs: '',
        reason: 'Native runtime diagnostics are unavailable.',
      };
    }
    const result = await this.runtime.diagnose(engine, inbound.listen, inbound.port, inbound.transport);
    return {
      available: true,
      inboundId: id,
      engine,
      checkedAt: new Date().toISOString(),
      ...result,
    };
  }

  async addInbound(input: CreateInboundInput): Promise<V2RayInbound> {
    const inbounds = this.store.listInbounds();
    const id = Math.max(0, ...inbounds.map((inbound) => inbound.id)) + 1;

    // --- 3x-ui client creation semantics: unique, valid emails; server-minted
    // UUIDs and 16-char lowercase subIds (client_crud.go / RandomUtil). ---
    const knownEmails = new Set<string>();
    const knownSubIds = new Set<string>();
    for (const existing of inbounds) {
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
    const clients: V2RayClient[] = (input.clients ?? []).map((client) => {
      const clientId = client.id ?? randomUUIDv4();
      const emailError = validateClientEmail(client.email);
      if (emailError) throw new Error(emailError);
      if (knownEmails.has(client.email)) {
        throw new Error(`Duplicate email: ${client.email}`);
      }
      knownEmails.add(client.email);
      const subId = client.subId ?? freshSubId();
      const subIdError = validateClientSubId(subId);
      if (subIdError) throw new Error(subIdError);
      if (client.subId !== undefined) {
        if (knownSubIds.has(subId)) {
          throw new Error(`subId already in use: ${subId}`);
        }
        knownSubIds.add(subId);
      }
      return {
        id: clientId,
        inboundId: id,
        email: client.email,
        secret: client.secret ?? clientId,
        flow: client.flow ?? '',
        subId,
        tgId: client.tgId ?? '',
        upBytes: client.upBytes ?? 0,
        downBytes: client.downBytes ?? 0,
        totalBytes: client.totalBytes ?? input.totalBytes ?? 0,
        expiryTime: client.expiryTime ?? input.expiryTime ?? 0,
        limitIp: client.limitIp ?? 0,
        resetDays: client.resetDays ?? 0,
        enable: client.enable ?? true,
        online: false,
      };
    });

    const transport: StreamTransport = input.transport ?? 'tcp';
    const security: StreamSecurity = input.security ?? 'none';
    const path = input.path ?? '/';
    const sni = input.sni ?? (security === 'reality' ? 'www.microsoft.com' : '');
    // 3x-ui canonicalizeStreamNetworkKey: transport named under "method" is
    // rewritten to the panel-canonical "network" key.
    const rawStreamInput = input.rawStreamSettingsJson
      ? normalizeStreamNetworkKey(input.rawStreamSettingsJson)
      : undefined;

    // --- 3x-ui REALITY semantics: a full consistent keypair is generated on
    // the server when the caller does not supply one; the private key never
    // leaves the server, share links carry only the public key. ---
    let realityPublicKey = input.realityPublicKey ?? '';
    let realityPrivateKey = input.realityPrivateKey ?? '';
    let realityShortIds = (input.realityShortIds ?? []).filter((value) => value.trim() !== '');
    if (input.realityShortId && realityShortIds.length === 0) realityShortIds = [input.realityShortId];

    // Public key hint carried by an externally built stream payload (migration path).
    const providedStream = rawStreamInput ? safeParseJsonLoose(rawStreamInput) : null;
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

    // --- 3x-ui tag semantics: `in-<port>-<tcp|udp|tcpudp>`, deduped with -2…-99. ---
    const streamForBits = providedStream ?? {
      network: transport,
      security,
    };
    const settingsForBits = safeParseJsonLoose(input.rawSettingsJson);
    const bits = inboundTransportBits(input.protocol, streamForBits, settingsForBits);
    const tagTaken = new Set(inbounds.map((inbound) => inbound.tag));
    const tag = generateUniqueInboundTag(input.port, bits, (candidate) => tagTaken.has(candidate));

    const defaultStream = fillStreamDefaults({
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
      clients,
      rawSettingsJson: input.rawSettingsJson ?? JSON.stringify({ clients: [], decryption: 'none' }),
      rawStreamSettingsJson: rawStreamInput ?? JSON.stringify(defaultStream),
      rawSniffingJson:
        input.rawSniffingJson ??
        '{"enabled":true,"destOverride":["http","tls","quic","fakedns"]}',
    });
    this.validateInbound(inbound);
    this.store.saveInbounds([...inbounds, inbound]);
    return structuredClone(inbound);
  }

  async updateInbound(
    id: number,
    patch: Partial<Omit<V2RayInbound, 'id'>>,
  ): Promise<V2RayInbound> {
    const inbounds = this.store.listInbounds();
    const index = inbounds.findIndex((inbound) => inbound.id === id);
    if (index < 0) throw new Error(`Inbound ${id} not found`);
    const updated = V2RayInboundSchema.parse({ ...inbounds[index], ...patch, id });
    this.validateInbound(updated);
    inbounds[index] = updated;
    this.store.saveInbounds(inbounds);
    return structuredClone(updated);
  }

  async deleteInbound(id: number): Promise<void> {
    const inbounds = this.store.listInbounds();
    this.store.saveInbounds(inbounds.filter((inbound) => inbound.id !== id));
  }

  async addClient(
    inboundId: number,
    input: Partial<V2RayClient> & { email: string },
  ): Promise<V2RayClient> {
    const inbound = this.store.getInbound(inboundId);
    if (!inbound) throw new Error(`Inbound ${inboundId} not found`);

    // 3x-ui client creation semantics: valid + globally unique email,
    // server-minted UUID and 16-char lowercase subId.
    const emailError = validateClientEmail(input.email);
    if (emailError) throw new Error(emailError);
    const allInbounds = this.store.listInbounds();
    for (const existing of allInbounds) {
      for (const existingClient of existing.clients) {
        if (existingClient.email === input.email) {
          throw new Error(`Duplicate email: ${input.email}`);
        }
      }
    }
    const id = input.id ?? randomUUIDv4();
    const client: V2RayClient = {
      id,
      inboundId,
      email: input.email,
      secret: input.secret ?? id,
      flow: input.flow ?? '',
      subId: input.subId ?? this.freshSubIdNotUsed(allInbounds),
      tgId: input.tgId ?? '',
      upBytes: input.upBytes ?? 0,
      downBytes: input.downBytes ?? 0,
      totalBytes: input.totalBytes ?? 0,
      expiryTime: input.expiryTime ?? 0,
      limitIp: input.limitIp ?? 0,
      resetDays: input.resetDays ?? 0,
      enable: input.enable ?? true,
      online: false,
    };
    const subIdError = validateClientSubId(client.subId);
    if (subIdError) throw new Error(subIdError);
    for (const existing of allInbounds) {
      for (const existingClient of existing.clients) {
        if (existingClient.subId === client.subId) {
          throw new Error(`subId already in use: ${client.subId}`);
        }
      }
    }
    await this.updateInbound(inboundId, { clients: [...inbound.clients, client] });
    return structuredClone(client);
  }

  private freshSubIdNotUsed(allInbounds: V2RayInbound[]): string {
    const used = new Set<string>();
    for (const existing of allInbounds) {
      for (const existingClient of existing.clients) used.add(existingClient.subId);
    }
    for (;;) {
      const candidate = randomLowerAndNum(16);
      if (!used.has(candidate)) return candidate;
    }
  }

  async updateClient(
    inboundId: number,
    clientId: string,
    patch: Partial<V2RayClient>,
  ): Promise<V2RayClient> {
    const inbound = this.store.getInbound(inboundId);
    if (!inbound) throw new Error(`Inbound ${inboundId} not found`);
    const index = inbound.clients.findIndex((client) => client.id === clientId);
    if (index < 0) throw new Error(`Client ${clientId} not found`);
    const updated = { ...inbound.clients[index]!, ...patch, id: clientId, inboundId };
    const clients = [...inbound.clients];
    clients[index] = updated;
    await this.updateInbound(inboundId, { clients });
    return structuredClone(updated);
  }

  async deleteClient(inboundId: number, clientId: string): Promise<void> {
    const inbound = this.store.getInbound(inboundId);
    if (!inbound) throw new Error(`Inbound ${inboundId} not found`);
    await this.updateInbound(inboundId, {
      clients: inbound.clients.filter((client) => client.id !== clientId),
    });
  }

  async resetClientTraffic(inboundId: number, email: string): Promise<void> {
    const inbound = this.store.getInbound(inboundId);
    if (!inbound) throw new Error(`Inbound ${inboundId} not found`);
    const clients = inbound.clients.map((client) =>
      client.email === email ? { ...client, upBytes: 0, downBytes: 0 } : client,
    );
    await this.updateInbound(inboundId, { clients });
  }

  async getOnlineClients(): Promise<string[]> {
    return this.simulationMode ? [] : [...this.currentOnlineEmails];
  }

  /** Pulls Xray's cumulative interval stats into durable client totals and enforces limits. */
  async collectClientTraffic(): Promise<void> {
    if (this.simulationMode) return;
    const [deltas, onlineEmails] = await Promise.all([
      this.runtime!.getClientTrafficDeltas?.() ?? Promise.resolve([]),
      this.runtime!.getOnlineClients(),
    ]);
    const deltaByEmail = new Map(deltas.map((delta) => [delta.email, delta]));
    this.currentOnlineEmails = [...onlineEmails];
    const online = new Set(onlineEmails);
    const inbounds = this.store.listInbounds();
    let changed = false;
    for (const inbound of inbounds) {
      for (const client of inbound.clients) {
        const delta = deltaByEmail.get(client.email);
        const isOnline = online.has(client.email);
        if (delta && (delta.upBytes > 0 || delta.downBytes > 0)) {
          client.upBytes += delta.upBytes;
          client.downBytes += delta.downBytes;
          changed = true;
        }
        if (client.online !== isOnline) {
          client.online = isOnline;
          changed = true;
        }
      }
    }
    if (changed) this.store.saveInbounds(inbounds);

    const activeClientKeys = this.activeClientKeys(inbounds);
    if (!this.sameSet(this.appliedClientKeys, activeClientKeys)) {
      const template = this.store.getXrayTemplate();
      if (template !== '{}') await this.runtime!.apply(this.compile(template), true);
      this.appliedClientKeys = activeClientKeys;
    }
  }

  async getXrayTemplate(): Promise<string> {
    return this.store.getXrayTemplate();
  }

  async updateXrayTemplate(templateJson: string, restartAfter = true): Promise<void> {
    // Validate and prepare all engine configs before changing the durable state.
    const configs = this.compile(templateJson);
    const previousTemplate = this.store.getXrayTemplate();
    this.store.saveXrayTemplate(templateJson);
    if (this.simulationMode) {
      this.appliedClientKeys = this.activeClientKeys(this.store.listInbounds());
      if (restartAfter) this.restartCount++;
      return;
    }
    try {
      await this.runtime!.apply(configs, restartAfter);
    } catch (err) {
      this.store.saveXrayTemplate(previousTemplate);
      throw err;
    }
    this.appliedClientKeys = this.activeClientKeys(this.store.listInbounds());
    if (restartAfter) this.restartCount++;
  }

  async restartXray(): Promise<void> {
    if (this.simulationMode) {
      this.restartCount++;
      return;
    }
    await this.runtime!.restart(this.compile(this.store.getXrayTemplate()));
    this.appliedClientKeys = this.activeClientKeys(this.store.listInbounds());
    this.restartCount++;
  }

  async exposeLegacyLoopbackInbounds(): Promise<number> {
    const inbounds = this.store.listInbounds();
    let count = 0;
    for (const inbound of inbounds) {
      if (inbound.listen === '127.0.0.1' || inbound.listen === 'localhost') {
        inbound.listen = '0.0.0.0';
        count++;
      }
    }
    if (count) this.store.saveInbounds(inbounds);
    return count;
  }

  seedOrReplaceInbound(inbound: V2RayInbound): V2RayInbound {
    const parsed = V2RayInboundSchema.parse(inbound);
    this.validateInbound(parsed);
    const inbounds = this.store.listInbounds();
    const index = inbounds.findIndex((candidate) => candidate.id === parsed.id);
    if (index < 0) inbounds.push(parsed);
    else inbounds[index] = parsed;
    this.store.saveInbounds(inbounds);
    return structuredClone(parsed);
  }

  private compile(templateJson: string): NativeEngineConfigs {
    const template = JSON.parse(templateJson) as CompiledXrayTemplate;
    const inbounds = this.store.listInbounds();
    const grouped = partitionInboundsByEngine(inbounds);
    for (const engineId of grouped.keys()) this.assertEngineAvailableForGroup(engineId);
    return {
      xray: compileXrayRuntimeConfig(template, grouped.get('xray') ?? []),
      singBox: compileSingBoxRuntimeConfig(template, grouped.get('sing-box') ?? []),
    };
  }

  validateInboundProtocol(protocol: V2RayProtocol): void {
    this.assertEngineAvailableForGroup(engineForProtocol(protocol));
  }

  validateInbound(inbound: V2RayInbound): void {
    this.validateInboundProtocol(inbound.protocol);
    if (inbound.port === 10085) {
      throw new Error('Port 10085 is reserved for FoxRouter’s loopback-only Xray statistics API');
    }
    if (
      engineForProtocol(inbound.protocol) === 'sing-box' &&
      inbound.clients.some((client) => client.totalBytes > 0)
    ) {
      throw new Error(
        `Inbound ${inbound.id} has per-client quotas, but this sing-box build does not expose per-user traffic counters; quota-bearing clients cannot be migrated or enabled safely`,
      );
    }
  }

  private assertEngineAvailableForGroup(engineId: ProtocolEngineId): void {
    if (!IMPLEMENTED_ENGINES.has(engineId)) {
      throw new Error(`Inbound engine ${engineId} is not yet installed in this FoxRouter build`);
    }
  }

  private activeClientKeys(inbounds: V2RayInbound[]): Set<string> {
    const now = Date.now();
    const keys = new Set<string>();
    for (const inbound of inbounds) {
      if (!inbound.enable || (inbound.expiryTime > 0 && inbound.expiryTime <= now)) continue;
      for (const client of inbound.clients) {
        const expired = client.expiryTime > 0 && client.expiryTime <= now;
        const overQuota = client.totalBytes > 0 && client.upBytes + client.downBytes >= client.totalBytes;
        if (client.enable && !expired && !overQuota) keys.add(`${inbound.id}/${client.id}`);
      }
    }
    return keys;
  }

  private sameSet(left: Set<string>, right: Set<string>): boolean {
    return left.size === right.size && [...left].every((key) => right.has(key));
  }

}
