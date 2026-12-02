import type { V2RayClient, V2RayInbound } from '@foxrouter/shared';
import type { CompiledXrayTemplate } from './xray-routing-compiler.js';
import { engineForProtocol } from './protocol-engines.js';

export interface XrayRuntimeConfig extends CompiledXrayTemplate {
  inbounds: Array<Record<string, unknown>>;
}

function parseObject(raw: string, label: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Report malformed engine settings with context below.
  }
  throw new Error(`${label} must be a JSON object`);
}

function enabledClients(clients: V2RayClient[]): V2RayClient[] {
  const now = Date.now();
  return clients.filter((client) =>
    client.enable &&
    (!client.expiryTime || client.expiryTime > now) &&
    (!client.totalBytes || client.upBytes + client.downBytes < client.totalBytes),
  );
}

function nativeUsers(inbound: V2RayInbound): Array<Record<string, unknown>> {
  const clients = enabledClients(inbound.clients);
  switch (inbound.protocol) {
    case 'vless':
      return clients.map((client) => ({
        id: client.id,
        email: client.email,
        flow: client.flow || undefined,
        level: 0,
      }));
    case 'vmess':
      return clients.map((client) => ({
        id: client.id,
        email: client.email,
        alterId: 0,
        security: 'auto',
        level: 0,
      }));
    case 'trojan':
      return clients.map((client) => ({
        password: client.secret,
        email: client.email,
        level: 0,
      }));
    case 'shadowsocks':
      return clients.map((client) => ({
        password: client.secret,
        email: client.email,
        level: 0,
      }));
    case 'http':
      return clients.map((client) => ({ user: client.email, pass: client.secret }));
    default:
      return [];
  }
}

/**
 * Builds the Xray-core inbounds from FoxRouter's persisted inbound model.
 * Metadata owned by 3x-ui (traffic limits, expiry, subscription IDs) is never
 * copied into Xray's protocol settings; it is managed by FoxRouter itself.
 */
export function compileXrayInbounds(inbounds: V2RayInbound[]): Array<Record<string, unknown>> {
  const now = Date.now();
  return inbounds
    .filter((inbound) => inbound.enable && (!inbound.expiryTime || inbound.expiryTime > now))
    .map((inbound) => {
      const engine = engineForProtocol(inbound.protocol);
      if (engine !== 'xray') {
        throw new Error(`Inbound ${inbound.id} uses ${inbound.protocol}, which is assigned to ${engine}`);
      }
      const settings = parseObject(inbound.rawSettingsJson, `Inbound ${inbound.id} settings`);
      const streamSettings = parseObject(
        inbound.rawStreamSettingsJson,
        `Inbound ${inbound.id} stream settings`,
      );
      const sniffing = parseObject(inbound.rawSniffingJson, `Inbound ${inbound.id} sniffing`);
      const users = nativeUsers(inbound);
      let protocol: string = inbound.protocol;
      let xraySettings: Record<string, unknown>;

      switch (inbound.protocol) {
        case 'vless':
          xraySettings = { ...settings, clients: users, decryption: 'none' };
          break;
        case 'vmess':
          xraySettings = { ...settings, clients: users };
          break;
        case 'trojan':
          xraySettings = { ...settings, users };
          break;
        case 'shadowsocks': {
          const method = String(settings.method ?? 'aes-256-gcm');
          xraySettings = {
            ...settings,
            method,
            network: settings.network ?? 'tcp,udp',
            users: method.startsWith('2022-')
              ? users
              : users.map((user) => ({ ...user, method })),
          };
          break;
        }
        case 'http':
          xraySettings = {
            ...settings,
            accounts: users.map((client) => ({ user: client.user, pass: client.pass })),
            allowTransparent: false,
          };
          break;
        case 'tunnel': {
          protocol = 'dokodemo-door';
          // Keep explicit Xray tunnel settings when imported; supply the
          // inbound's network defaults when the source database omitted them.
          xraySettings = {
            ...settings,
            network: settings.network ?? 'tcp,udp',
          };
          break;
        }
        default:
          throw new Error(`Inbound protocol ${inbound.protocol} is not supported by Xray-core`);
      }

      return {
        tag: inbound.tag,
        listen: inbound.listen,
        port: inbound.port,
        protocol,
        settings: xraySettings,
        streamSettings,
        sniffing,
      };
    });
}

export function compileXrayRuntimeConfig(
  template: CompiledXrayTemplate,
  inbounds: V2RayInbound[],
): XrayRuntimeConfig {
  const compiledInbounds = compileXrayInbounds(inbounds);
  if (compiledInbounds.length > 0 && template.api?.tag) {
    const apiPort = 10085;
    if (compiledInbounds.some((inbound) => Number(inbound.port) === apiPort)) {
      throw new Error(`Xray API port ${apiPort} conflicts with a managed inbound`);
    }
    compiledInbounds.push({
      tag: template.api.tag,
      listen: '127.0.0.1',
      port: apiPort,
      protocol: 'dokodemo-door',
      settings: { address: '127.0.0.1', port: apiPort, network: 'tcp' },
    });
  }
  return {
    ...template,
    inbounds: compiledInbounds,
  };
}
