import {
  MOZILLA_ALLOWED_TCP_PORTS,
  MOZILLA_ALLOWED_UDP_PORTS,
  NonWebPortPolicy,
  ProxyPool,
  V2RayInbound,
} from '@foxrouter/shared';

export interface PoolSocksCredentials {
  pool: ProxyPool;
  socksPassword: string;
}

export interface XrayOutboundConfig {
  tag: string;
  protocol: 'socks' | 'freedom' | 'blackhole' | 'wireguard';
  settings?: Record<string, unknown>;
}

export interface XrayRoutingRule {
  type: 'field';
  inboundTag?: string[];
  ip?: string[];
  domain?: string[];
  network?: 'tcp' | 'udp' | 'tcp,udp';
  port?: string;
  outboundTag: string;
}

export interface CompiledXrayTemplate {
  log: {
    loglevel: 'warning';
  };
  api: {
    tag: 'api';
    services: string[];
  };
  stats: Record<string, never>;
  policy: {
    levels: Record<
      string,
      {
        statsUserUplink: boolean;
        statsUserDownlink: boolean;
        statsUserOnline: boolean;
      }
    >;
    system: {
      statsInboundUplink: boolean;
      statsInboundDownlink: boolean;
      statsOutboundUplink: boolean;
      statsOutboundDownlink: boolean;
    };
  };
  outbounds: XrayOutboundConfig[];
  routing: {
    domainStrategy: 'IPIfNonMatch';
    rules: XrayRoutingRule[];
  };
}

export function poolOutboundTag(poolId: string): string {
  return poolId === 'pool-default' ? 'firefox-pool-default' : `firefox-pool-${poolId}`;
}

/**
 * Deterministically compiles Xray `outbounds` and `routing.rules` for `3x-ui`'s `xrayTemplateConfig`:
 * 1. SSRF / Bogon Loopback Guard (`geoip:private` -> `block-blackhole`) ALWAYS precedes all egress rules!
 * 2. Optional Ad-Blocking (`geosite:category-ads-all` -> `block-blackhole`).
 * 3. Custom Inbound Pool Pinning (Mozilla allowed TCP/UDP ports -> `firefox-pool-<id>`).
 * 4. Default Mozilla Allowed TCP Ports (`80,443,8080,8443`) & UDP Ports (`80,443,3478,8080,8443,49152-65534`) -> `firefox-pool-default`.
 * 5. Non-Web Port Catch-All -> `strict_block` (`block-blackhole`), `direct_vps` (`direct-vps`), or `warp_fallback` / `custom_socks`.
 */
export function compileXrayRoutingTemplate(params: {
  pools: PoolSocksCredentials[];
  nonWebPolicy: NonWebPortPolicy;
  inbounds?: V2RayInbound[];
}): CompiledXrayTemplate {
  const { pools, nonWebPolicy, inbounds = [] } = params;

  const outbounds: XrayOutboundConfig[] = [];

  // Ensure default pool is listed first so Xray's primary outbound is always Firefox
  const sortedPools = [...pools].sort((a, b) =>
    a.pool.isDefault === b.pool.isDefault ? 0 : a.pool.isDefault ? -1 : 1,
  );

  for (const { pool, socksPassword } of sortedPools) {
    if (pool.listenHost !== '127.0.0.1') {
      throw new Error(`Security violation: pool ${pool.id} listenHost must be 127.0.0.1`);
    }
    const users =
      pool.socksUsername && socksPassword
        ? [{ user: pool.socksUsername, pass: socksPassword }]
        : undefined;

    outbounds.push({
      tag: poolOutboundTag(pool.id),
      protocol: 'socks',
      settings: {
        servers: [
          {
            address: '127.0.0.1',
            port: pool.listenPort,
            ...(users ? { users } : {}),
          },
        ],
      },
    });
  }

  // Always define direct-vps and block-blackhole outbounds
  outbounds.push({
    tag: 'direct-vps',
    protocol: 'freedom',
    settings: {
      domainStrategy: 'UseIP',
    },
  });

  outbounds.push({
    tag: 'block-blackhole',
    protocol: 'blackhole',
    settings: {
      response: { type: 'none' },
    },
  });

  if (nonWebPolicy.mode === 'custom_socks' || nonWebPolicy.mode === 'warp_fallback') {
    const fallbackTag =
      nonWebPolicy.mode === 'warp_fallback' ? 'warp-outbound' : 'custom-socks-fallback';
    const hasAuth =
      Boolean(nonWebPolicy.customSocksUsername) && Boolean(nonWebPolicy.customSocksPassword);

    outbounds.push({
      tag: fallbackTag,
      protocol: 'socks',
      settings: {
        servers: [
          {
            address: nonWebPolicy.customSocksHost || '127.0.0.1',
            port: nonWebPolicy.customSocksPort || 40000,
            ...(hasAuth
              ? {
                  users: [
                    {
                      user: nonWebPolicy.customSocksUsername,
                      pass: nonWebPolicy.customSocksPassword,
                    },
                  ],
                }
              : {}),
          },
        ],
      },
    });
  }

  const rules: XrayRoutingRule[] = [
    // 0. Internal gRPC stats API rule for 3x-ui
    {
      type: 'field',
      inboundTag: ['api'],
      outboundTag: 'api',
    },
  ];

  // 1. SSRF & Private/Loopback Bogon Protection (MUST always precede proxy/direct rules)
  rules.push({
    type: 'field',
    ip: [
      'geoip:private',
      '127.0.0.0/8',
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '169.254.0.0/16',
      '::1/128',
      'fc00::/7',
      'fe80::/10',
    ],
    outboundTag: 'block-blackhole',
  });

  // 2. Optional Ad-Blocking
  if (nonWebPolicy.blockAds) {
    rules.push({
      type: 'field',
      domain: ['geosite:category-ads-all'],
      outboundTag: 'block-blackhole',
    });
  }

  // 3. Per-Inbound Custom Pool Pinning (for inbounds mapped to secondary country pools)
  const validPoolIds = new Set(sortedPools.map((p) => p.pool.id));
  const tagsByPool = new Map<string, string[]>();

  for (const inb of inbounds) {
    if (
      inb.enable &&
      inb.targetPoolId &&
      inb.targetPoolId !== 'pool-default' &&
      validPoolIds.has(inb.targetPoolId)
    ) {
      const list = tagsByPool.get(inb.targetPoolId) ?? [];
      list.push(inb.tag);
      tagsByPool.set(inb.targetPoolId, list);
    }
  }

  for (const [poolId, inboundTags] of tagsByPool.entries()) {
    const outTag = poolOutboundTag(poolId);
    rules.push({
      type: 'field',
      inboundTag: inboundTags,
      network: 'tcp',
      port: MOZILLA_ALLOWED_TCP_PORTS,
      outboundTag: outTag,
    });
    rules.push({
      type: 'field',
      inboundTag: inboundTags,
      network: 'udp',
      port: MOZILLA_ALLOWED_UDP_PORTS,
      outboundTag: outTag,
    });
  }

  // 4. Default Mozilla Allowed TCP & UDP Ports -> Primary Firefox Account Pool
  rules.push({
    type: 'field',
    network: 'tcp',
    port: MOZILLA_ALLOWED_TCP_PORTS,
    outboundTag: 'firefox-pool-default',
  });

  rules.push({
    type: 'field',
    network: 'udp',
    port: MOZILLA_ALLOWED_UDP_PORTS,
    outboundTag: 'firefox-pool-default',
  });

  // 5. Non-Web Port Catch-All Rule (all remaining ports 1-65535)
  let catchAllOutbound = 'block-blackhole';
  if (nonWebPolicy.mode === 'direct_vps') {
    catchAllOutbound = 'direct-vps';
  } else if (nonWebPolicy.mode === 'warp_fallback') {
    catchAllOutbound = 'warp-outbound';
  } else if (nonWebPolicy.mode === 'custom_socks') {
    catchAllOutbound = 'custom-socks-fallback';
  }

  rules.push({
    type: 'field',
    network: 'tcp,udp',
    port: '1-65535',
    outboundTag: catchAllOutbound,
  });

  return {
    log: { loglevel: 'warning' },
    api: {
      tag: 'api',
      services: ['HandlerService', 'LoggerService', 'StatsService'],
    },
    stats: {},
    policy: {
      levels: {
        '0': {
          statsUserUplink: true,
          statsUserDownlink: true,
          statsUserOnline: true,
        },
      },
      system: {
        statsInboundUplink: true,
        statsInboundDownlink: true,
        statsOutboundUplink: true,
        statsOutboundDownlink: true,
      },
    },
    outbounds,
    routing: {
      domainStrategy: 'IPIfNonMatch',
      rules,
    },
  };
}
