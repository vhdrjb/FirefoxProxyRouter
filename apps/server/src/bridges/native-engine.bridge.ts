import { randomUUID } from 'node:crypto';
import type {
  StreamSecurity,
  StreamTransport,
  V2RayClient,
  V2RayInbound,
  V2RayProtocol,
} from '@foxrouter/shared';
import { V2RayInboundSchema } from '@foxrouter/shared';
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
    const clients: V2RayClient[] = (input.clients ?? []).map((client) => {
      const clientId = client.id ?? randomUUID();
      return {
        id: clientId,
        inboundId: id,
        email: client.email,
        secret: client.secret ?? clientId,
        flow: client.flow ?? '',
        subId: client.subId ?? randomUUID().replace(/-/g, '').slice(0, 16),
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
    const inbound = V2RayInboundSchema.parse({
      id,
      remark: input.remark,
      tag: `inbound-${input.port}`,
      enable: input.enable ?? true,
      listen: input.listen ?? '0.0.0.0',
      port: input.port,
      protocol: input.protocol,
      transport,
      security,
      path: input.path ?? '/',
      serviceName: input.serviceName ?? '',
      sni: input.sni ?? '',
      realityPublicKey: input.realityPublicKey ?? '',
      realityShortId: input.realityShortId ?? '',
      realityDest: input.realityDest ?? '',
      targetPoolId: input.targetPoolId ?? 'pool-default',
      upBytes: 0,
      downBytes: 0,
      totalBytes: input.totalBytes ?? 0,
      expiryTime: input.expiryTime ?? 0,
      clients,
      rawSettingsJson: input.rawSettingsJson ?? JSON.stringify({ clients: [], decryption: 'none' }),
      rawStreamSettingsJson:
        input.rawStreamSettingsJson ??
        JSON.stringify({
          network: transport,
          security,
          ...(transport === 'ws' ? { wsSettings: { path: input.path ?? '/' } } : {}),
          ...(transport === 'grpc' ? { grpcSettings: { serviceName: input.serviceName ?? 'grpc' } } : {}),
          ...(security === 'tls' ? { tlsSettings: { serverName: input.sni ?? '' } } : {}),
          ...(security === 'reality'
            ? {
                realitySettings: {
                  dest: input.realityDest ?? 'www.microsoft.com:443',
                  serverNames: input.sni ? [input.sni] : ['www.microsoft.com'],
                  shortIds: input.realityShortId ? [input.realityShortId] : ['a1b2c3d4'],
                  settings: { publicKey: input.realityPublicKey ?? '', fingerprint: 'firefox' },
                },
              }
            : {}),
        }),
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
    const id = input.id ?? randomUUID();
    const client: V2RayClient = {
      id,
      inboundId,
      email: input.email,
      secret: input.secret ?? id,
      flow: input.flow ?? '',
      subId: input.subId ?? randomUUID().replace(/-/g, '').slice(0, 16),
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
    await this.updateInbound(inboundId, { clients: [...inbound.clients, client] });
    return structuredClone(client);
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
