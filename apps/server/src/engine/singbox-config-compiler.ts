import type { V2RayClient, V2RayInbound } from '@foxrouter/shared';
import type { CompiledXrayTemplate, XrayOutboundConfig } from './xray-routing-compiler.js';
import { engineForProtocol } from './protocol-engines.js';

export interface SingBoxRuntimeConfig {
  log: { level: string };
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<Record<string, unknown>>;
  route: { rules: Array<Record<string, unknown>>; final?: string };
}

function parseObject(raw: string, label: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Use one consistent validation error for malformed stored settings.
  }
  throw new Error(`${label} must be a JSON object`);
}

function activeClients(inbound: V2RayInbound): V2RayClient[] {
  const now = Date.now();
  return inbound.clients.filter((client) =>
    client.enable &&
    (!client.expiryTime || client.expiryTime > now) &&
    (!client.totalBytes || client.upBytes + client.downBytes < client.totalBytes),
  );
}

function certPaths(streamSettings: Record<string, unknown>): {
  certificate_path?: string;
  key_path?: string;
} {
  const tls = streamSettings.tlsSettings as Record<string, unknown> | undefined;
  const certificates = tls?.certificates;
  if (!Array.isArray(certificates) || certificates.length === 0) return {};
  const cert = certificates[0] as Record<string, unknown>;
  const certificate = cert.certificateFile;
  const key = cert.keyFile;
  return {
    ...(typeof certificate === 'string' ? { certificate_path: certificate } : {}),
    ...(typeof key === 'string' ? { key_path: key } : {}),
  };
}

export function compileSingBoxInbounds(inbounds: V2RayInbound[]): Array<Record<string, unknown>> {
  const now = Date.now();
  return inbounds
    .filter((inbound) =>
      inbound.enable &&
      (!inbound.expiryTime || inbound.expiryTime > now) &&
      engineForProtocol(inbound.protocol) === 'sing-box',
    )
    .map((inbound) => {
      const settings = parseObject(inbound.rawSettingsJson, `Inbound ${inbound.id} settings`);
      const stream = parseObject(inbound.rawStreamSettingsJson, `Inbound ${inbound.id} stream settings`);
      const tls = certPaths(stream);
      const base = {
        tag: inbound.tag,
        listen: inbound.listen,
        listen_port: inbound.port,
      };
      const clients = activeClients(inbound);

      switch (inbound.protocol) {
        case 'hysteria':
          return {
            ...base,
            type: 'hysteria2',
            users: clients.map((client) => ({ name: client.email, password: client.secret })),
            tls: {
              enabled: true,
              server_name: inbound.sni || undefined,
              ...tls,
            },
            ...(typeof settings.obfs === 'object' ? { obfs: settings.obfs } : {}),
          };
        case 'tuic':
          return {
            ...base,
            type: 'tuic',
            users: clients.map((client) => ({ uuid: client.id, password: client.secret })),
            congestion_control: 'bbr',
            tls: {
              enabled: true,
              server_name: inbound.sni || undefined,
              ...tls,
            },
          };
        case 'mixed':
          return {
            ...base,
            type: 'mixed',
            users: clients.map((client) => ({ username: client.email, password: client.secret })),
          };
        default:
          throw new Error(`Inbound protocol ${inbound.protocol} is not assigned to sing-box`);
      }
    });
}

function singBoxOutbound(outbound: XrayOutboundConfig): Record<string, unknown> {
  if (outbound.protocol === 'socks') {
    const server = (outbound.settings?.servers as Array<Record<string, unknown>> | undefined)?.[0];
    if (!server) throw new Error(`SOCKS outbound ${outbound.tag} has no server`);
    const user = (server.users as Array<Record<string, unknown>> | undefined)?.[0];
    return {
      type: 'socks',
      tag: outbound.tag,
      server: server.address,
      server_port: server.port,
      ...(user ? { username: user.user, password: user.pass } : {}),
    };
  }
  if (outbound.protocol === 'freedom') return { type: 'direct', tag: outbound.tag };
  if (outbound.protocol === 'blackhole') return { type: 'block', tag: outbound.tag };
  throw new Error(`Cannot translate Xray outbound ${outbound.protocol} into sing-box`);
}

function translatePortSelector(selector: string): Partial<Pick<Record<string, unknown>, 'port' | 'port_range'>> {
  const ports: number[] = [];
  const ranges: string[] = [];
  for (const part of selector.split(',').map((value) => value.trim()).filter(Boolean)) {
    if (/^\d+$/.test(part)) {
      ports.push(Number(part));
    } else if (/^\d+-\d+$/.test(part)) {
      ranges.push(part);
    } else {
      throw new Error(`Invalid Xray port selector: ${part}`);
    }
  }
  return {
    ...(ports.length > 0 ? { port: ports } : {}),
    ...(ranges.length > 0 ? { port_range: ranges } : {}),
  };
}

function singBoxRouteRule(rule: CompiledXrayTemplate['routing']['rules'][number]): Record<string, unknown> {
  return {
    ...(rule.inboundTag ? { inbound: rule.inboundTag } : {}),
    ...(rule.ip ? { ip_cidr: rule.ip } : {}),
    ...(rule.domain ? { domain: rule.domain } : {}),
    ...(rule.network ? { network: rule.network.split(',') } : {}),
    ...(rule.port ? translatePortSelector(rule.port) : {}),
    outbound: rule.outboundTag,
  };
}

/** Compiles sing-box's inbound/runtime subset and reuses FoxRouter's egress policy. */
export function compileSingBoxRuntimeConfig(
  template: CompiledXrayTemplate,
  inbounds: V2RayInbound[],
): SingBoxRuntimeConfig {
  const outbounds = template.outbounds
    .filter((outbound) => outbound.protocol !== 'wireguard')
    .map(singBoxOutbound);
  const routeRules = template.routing.rules.map(singBoxRouteRule);
  const defaultOutbound = outbounds.find((outbound) => outbound.tag === 'firefox-pool-default')?.tag;
  return {
    log: { level: 'warn' },
    inbounds: compileSingBoxInbounds(inbounds),
    outbounds,
    route: {
      rules: routeRules,
      ...(typeof defaultOutbound === 'string' ? { final: defaultOutbound } : {}),
    },
  };
}
