import type { V2RayInbound, V2RayProtocol } from '@foxrouter/shared';

/** Each protocol is emitted only by the runtime that implements its wire format. */
export type ProtocolEngineId = 'xray' | 'sing-box' | 'mtproxy' | 'unsupported';

const protocolEngines: Record<V2RayProtocol, ProtocolEngineId> = {
  vless: 'xray',
  vmess: 'xray',
  trojan: 'xray',
  shadowsocks: 'xray',
  http: 'xray',
  tunnel: 'xray',
  hysteria: 'sing-box',
  tuic: 'sing-box',
  wireguard: 'unsupported',
  mixed: 'sing-box',
  amneziawg: 'unsupported',
  mtproto: 'mtproxy',
};

export function engineForProtocol(protocol: V2RayProtocol): ProtocolEngineId {
  return protocolEngines[protocol];
}

export function partitionInboundsByEngine(
  inbounds: V2RayInbound[],
): Map<ProtocolEngineId, V2RayInbound[]> {
  const groups = new Map<ProtocolEngineId, V2RayInbound[]>();
  for (const inbound of inbounds) {
    if (!inbound.enable) continue;
    const engineId = engineForProtocol(inbound.protocol);
    const group = groups.get(engineId) ?? [];
    group.push(inbound);
    groups.set(engineId, group);
  }
  return groups;
}
