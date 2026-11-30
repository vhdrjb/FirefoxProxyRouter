import { V2RayClient, V2RayInbound } from '@foxrouter/shared';

export interface LinkGeneratorEndpointOptions {
  /** Fallback VPS IP or hostname when Cloudflare exposure is 'off' */
  publicHost: string;
  /** Optional Cloudflare Clean IP/CNAME list for extra anti-censorship endpoints */
  cleanCloudflareIps?: string[];
}

export interface GeneratedClientLink {
  label: string;
  protocol: V2RayInbound['protocol'];
  uri: string;
  wireguardConf?: string;
}

interface ResolvedExternalEndpoint {
  connectHost: string;
  connectPort: number;
  effectiveSecurity: 'none' | 'tls' | 'reality';
  effectiveSni: string;
  hostHeader: string;
}

function resolveEndpoint(
  inbound: V2RayInbound,
  options: LinkGeneratorEndpointOptions,
  overrideConnectHost?: string,
): ResolvedExternalEndpoint {
  const isCloudflare =
    (inbound.cloudflareExposure === 'tunnel' || inbound.cloudflareExposure === 'cdn') &&
    inbound.cloudflareHostname.trim().length > 0;

  if (isCloudflare) {
    const cfHost = inbound.cloudflareHostname.trim();
    return {
      connectHost: overrideConnectHost ?? cfHost,
      connectPort: 443,
      effectiveSecurity: 'tls',
      effectiveSni: cfHost,
      hostHeader: cfHost,
    };
  }

  return {
    connectHost: overrideConnectHost ?? options.publicHost,
    connectPort: inbound.port,
    effectiveSecurity: inbound.security,
    effectiveSni: inbound.sni || options.publicHost,
    hostHeader: inbound.sni || '',
  };
}

function safeParseJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Generates standard client share URIs for any 3x-ui protocol:
 * - VLESS (TCP, REALITY, WS, gRPC, HTTPUpgrade, XHTTP/SplitHTTP)
 * - VMess (standard v2 Base64 JSON)
 * - Trojan (TLS, REALITY, WS, gRPC)
 * - Shadowsocks (SIP002 & Shadowsocks-2022 multi-user `serverKey:userKey`)
 * - Hysteria2 (`hysteria2://`)
 * - TUIC v5 (`tuic://`)
 * - WireGuard & AmneziaWG (`wireguard://` + native `.conf` with Jc/Jmin/Jmax/S1/S2/H1-H4)
 * - MTProto (`tg://proxy`)
 */
export function generateClientShareLinks(
  inbound: V2RayInbound,
  client: V2RayClient,
  options: LinkGeneratorEndpointOptions,
): GeneratedClientLink[] {
  const results: GeneratedClientLink[] = [];
  const baseLabel = `${inbound.remark}-${client.email}`;

  const primary = buildSingleLink(inbound, client, options, baseLabel);
  if (primary) {
    results.push(primary);
  }

  // If inbound is exposed via Cloudflare Tunnel or CDN and clean Cloudflare IPs are configured,
  // emit bonus Clean-IP share links automatically!
  const isCf =
    (inbound.cloudflareExposure === 'tunnel' || inbound.cloudflareExposure === 'cdn') &&
    inbound.cloudflareHostname.trim().length > 0;

  if (isCf && options.cleanCloudflareIps && options.cleanCloudflareIps.length > 0) {
    for (let i = 0; i < options.cleanCloudflareIps.length; i++) {
      const cleanIp = options.cleanCloudflareIps[i]!.trim();
      if (!cleanIp) continue;
      const cleanLabel = `${baseLabel}-CF-${i + 1}`;
      const alt = buildSingleLink(inbound, client, options, cleanLabel, cleanIp);
      if (alt) {
        results.push(alt);
      }
    }
  }

  return results;
}

function buildSingleLink(
  inbound: V2RayInbound,
  client: V2RayClient,
  options: LinkGeneratorEndpointOptions,
  label: string,
  overrideConnectHost?: string,
): GeneratedClientLink | null {
  const ep = resolveEndpoint(inbound, options, overrideConnectHost);
  const tagFragment = encodeURIComponent(label);
  const urlHost = formatHostForUrl(ep.connectHost);
  const rawSettings = safeParseJson(inbound.rawSettingsJson);
  const rawStream = safeParseJson(inbound.rawStreamSettingsJson);

  switch (inbound.protocol) {
    case 'vless': {
      const params = new URLSearchParams();
      params.set('type', inbound.transport === 'raw' ? 'tcp' : inbound.transport);
      params.set('encryption', 'none');
      params.set('security', ep.effectiveSecurity);

      if (inbound.transport === 'ws' || inbound.transport === 'httpupgrade' || inbound.transport === 'xhttp') {
        params.set('path', inbound.path || '/');
        if (ep.hostHeader) {
          params.set('host', ep.hostHeader);
        }
        if (inbound.transport === 'xhttp') {
          const xhttpCfg = rawStream.xhttpSettings as Record<string, unknown> | undefined;
          params.set('mode', String(xhttpCfg?.mode ?? 'auto'));
        }
      } else if (inbound.transport === 'grpc') {
        params.set('serviceName', inbound.serviceName || 'grpc');
        params.set('mode', 'gun');
      }

      if (ep.effectiveSecurity === 'tls') {
        if (ep.effectiveSni) {
          params.set('sni', ep.effectiveSni);
        }
        params.set('fp', 'firefox');
        params.set(
          'alpn',
          inbound.transport === 'ws' || inbound.transport === 'httpupgrade'
            ? 'http/1.1'
            : inbound.transport === 'xhttp'
              ? 'h3,h2,http/1.1'
              : 'h2,http/1.1',
        );
      } else if (ep.effectiveSecurity === 'reality') {
        params.set('pbk', inbound.realityPublicKey);
        if (inbound.sni) {
          params.set('sni', inbound.sni);
        }
        params.set('fp', 'firefox');
        if (inbound.realityShortId) {
          params.set('sid', inbound.realityShortId);
        }
        params.set('spx', '/');
        if (client.flow) {
          params.set('flow', client.flow);
        }
      }

      return {
        label,
        protocol: 'vless',
        uri: `vless://${encodeURIComponent(client.id)}@${urlHost}:${ep.connectPort}?${params.toString()}#${tagFragment}`,
      };
    }

    case 'vmess': {
      const netType = inbound.transport === 'raw' ? 'tcp' : inbound.transport;
      const vmessPayload = {
        v: '2',
        ps: label,
        add: ep.connectHost,
        port: String(ep.connectPort),
        id: client.id,
        aid: '0',
        scy: 'auto',
        net: netType,
        type: 'none',
        host: ep.hostHeader,
        path:
          inbound.transport === 'grpc'
            ? inbound.serviceName || 'grpc'
            : inbound.path || '/',
        tls: ep.effectiveSecurity === 'tls' ? 'tls' : '',
        sni: ep.effectiveSecurity === 'tls' ? ep.effectiveSni : '',
        alpn:
          ep.effectiveSecurity === 'tls'
            ? inbound.transport === 'ws'
              ? 'http/1.1'
              : 'h2,http/1.1'
            : '',
        fp: ep.effectiveSecurity === 'tls' ? 'firefox' : '',
      };
      const encoded = Buffer.from(JSON.stringify(vmessPayload), 'utf8').toString('base64');
      return {
        label,
        protocol: 'vmess',
        uri: `vmess://${encoded}`,
      };
    }

    case 'trojan': {
      const params = new URLSearchParams();
      params.set('type', inbound.transport === 'raw' ? 'tcp' : inbound.transport);
      params.set('security', ep.effectiveSecurity);

      if (inbound.transport === 'ws' || inbound.transport === 'httpupgrade' || inbound.transport === 'xhttp') {
        params.set('path', inbound.path || '/');
        if (ep.hostHeader) params.set('host', ep.hostHeader);
      } else if (inbound.transport === 'grpc') {
        params.set('serviceName', inbound.serviceName || 'grpc');
      }

      if (ep.effectiveSecurity === 'tls') {
        if (ep.effectiveSni) params.set('sni', ep.effectiveSni);
        params.set('fp', 'firefox');
      } else if (ep.effectiveSecurity === 'reality') {
        params.set('pbk', inbound.realityPublicKey);
        if (inbound.sni) params.set('sni', inbound.sni);
        if (inbound.realityShortId) params.set('sid', inbound.realityShortId);
        params.set('fp', 'firefox');
      }

      return {
        label,
        protocol: 'trojan',
        uri: `trojan://${encodeURIComponent(client.secret)}@${urlHost}:${ep.connectPort}?${params.toString()}#${tagFragment}`,
      };
    }

    case 'shadowsocks': {
      const method = String(rawSettings.method ?? '2022-blake3-aes-128-gcm');
      const serverPassword = typeof rawSettings.password === 'string' ? rawSettings.password : '';
      const combinedPassword =
        method.startsWith('2022-') && serverPassword && serverPassword !== client.secret
          ? `${serverPassword}:${client.secret}`
          : client.secret;
      const userInfo = Buffer.from(`${method}:${combinedPassword}`, 'utf8')
        .toString('base64url');

      return {
        label,
        protocol: 'shadowsocks',
        uri: `ss://${userInfo}@${urlHost}:${ep.connectPort}#${tagFragment}`,
      };
    }

    case 'hysteria': {
      const params = new URLSearchParams();
      if (ep.effectiveSni) params.set('sni', ep.effectiveSni);
      const obfs = rawSettings.obfs as Record<string, unknown> | undefined;
      if (obfs?.type && obfs?.password) {
        params.set('obfs', String(obfs.type));
        params.set('obfs-password', String(obfs.password));
      }
      if (rawSettings.insecure === true) {
        params.set('insecure', '1');
      }
      return {
        label,
        protocol: 'hysteria',
        uri: `hysteria2://${encodeURIComponent(client.secret)}@${urlHost}:${ep.connectPort}/?${params.toString()}#${tagFragment}`,
      };
    }

    case 'tuic': {
      const params = new URLSearchParams();
      params.set('congestion_control', String(rawSettings.congestionControl ?? 'bbr'));
      params.set('alpn', String(rawSettings.alpn ?? 'h3'));
      params.set('udp_relay_mode', String(rawSettings.udpRelayMode ?? 'native'));
      if (ep.effectiveSni) params.set('sni', ep.effectiveSni);
      const uuid = encodeURIComponent(client.id);
      const pass = encodeURIComponent(client.secret);
      return {
        label,
        protocol: 'tuic',
        uri: `tuic://${uuid}:${pass}@${urlHost}:${ep.connectPort}?${params.toString()}#${tagFragment}`,
      };
    }

    case 'wireguard':
    case 'amneziawg': {
      const serverPubKey = String(rawSettings.pubKey ?? rawSettings.publicKey ?? 'SERVER_PUBLIC_KEY');
      const peerAddress = String(rawSettings.address ?? '10.66.66.2/32');
      const mtu = Number(rawSettings.mtu ?? 1420);
      const params = new URLSearchParams();
      params.set('publickey', serverPubKey);
      params.set('address', peerAddress);
      params.set('mtu', String(mtu));

      const confLines: string[] = [
        '[Interface]',
        `PrivateKey = ${client.secret}`,
        `Address = ${peerAddress}`,
        'DNS = 1.1.1.1, 8.8.8.8',
        `MTU = ${mtu}`,
      ];

      if (inbound.protocol === 'amneziawg') {
        const awgKeys = ['Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'H1', 'H2', 'H3', 'H4'] as const;
        for (const k of awgKeys) {
          if (rawSettings[k] !== undefined) {
            confLines.push(`${k} = ${String(rawSettings[k])}`);
          }
        }
      }

      confLines.push(
        '',
        '[Peer]',
        `PublicKey = ${serverPubKey}`,
        'AllowedIPs = 0.0.0.0/0, ::/0',
        `Endpoint = ${urlHost}:${ep.connectPort}`,
        'PersistentKeepalive = 25',
      );

      return {
        label,
        protocol: inbound.protocol,
        uri: `wireguard://${encodeURIComponent(client.secret)}@${urlHost}:${ep.connectPort}?${params.toString()}#${tagFragment}`,
        wireguardConf: `${confLines.join('\n')}\n`,
      };
    }

    case 'mtproto': {
      const params = new URLSearchParams({
        server: ep.connectHost,
        port: String(ep.connectPort),
        secret: client.secret,
      });
      return {
        label,
        protocol: 'mtproto',
        uri: `tg://proxy?${params.toString()}`,
      };
    }

    default:
      return null;
  }
}

export interface ClashProxyEntry {
  name: string;
  type: string;
  server: string;
  port: number;
  [key: string]: unknown;
}

/**
 * Renders Clash / Mihomo YAML subscription configuration for supported V2Ray inbounds.
 */
export function generateClashMetaYaml(
  items: Array<{ inbound: V2RayInbound; client: V2RayClient }>,
  options: LinkGeneratorEndpointOptions,
): string {
  const proxies: ClashProxyEntry[] = [];

  for (const { inbound, client } of items) {
    if (!inbound.enable || !client.enable) continue;
    const isCf =
      (inbound.cloudflareExposure === 'tunnel' || inbound.cloudflareExposure === 'cdn') &&
      inbound.cloudflareHostname.trim().length > 0;
    const hostTargets: Array<{ suffix: string; overrideHost?: string }> = [{ suffix: '' }];
    if (isCf && options.cleanCloudflareIps && options.cleanCloudflareIps.length > 0) {
      options.cleanCloudflareIps.forEach((ip, idx) => {
        const trimmed = ip.trim();
        if (trimmed) {
          hostTargets.push({ suffix: `-CF-${idx + 1}`, overrideHost: trimmed });
        }
      });
    }

    for (const target of hostTargets) {
      const ep = resolveEndpoint(inbound, options, target.overrideHost);
      const name = `${inbound.remark}-${client.email}${target.suffix}`;

      if (inbound.protocol === 'vless') {
        const entry: ClashProxyEntry = {
          name,
          type: 'vless',
          server: ep.connectHost,
          port: ep.connectPort,
          uuid: client.id,
          udp: true,
          tls: ep.effectiveSecurity === 'tls' || ep.effectiveSecurity === 'reality',
          network: inbound.transport === 'raw' ? 'tcp' : inbound.transport,
          'client-fingerprint': 'firefox',
        };
        if (ep.effectiveSni) entry.servername = ep.effectiveSni;
        if (ep.effectiveSecurity === 'reality') {
          entry['reality-opts'] = {
            'public-key': inbound.realityPublicKey,
            'short-id': inbound.realityShortId,
          };
          if (client.flow) entry.flow = client.flow;
        }
        if (inbound.transport === 'ws') {
          entry['ws-opts'] = {
            path: inbound.path || '/',
            headers: ep.hostHeader ? { Host: ep.hostHeader } : {},
          };
        } else if (inbound.transport === 'grpc') {
          entry['grpc-opts'] = { 'grpc-service-name': inbound.serviceName || 'grpc' };
        }
        proxies.push(entry);
      } else if (inbound.protocol === 'vmess') {
        const entry: ClashProxyEntry = {
          name,
          type: 'vmess',
          server: ep.connectHost,
          port: ep.connectPort,
          uuid: client.id,
          alterId: 0,
          cipher: 'auto',
          udp: true,
          tls: ep.effectiveSecurity === 'tls',
          network: inbound.transport === 'raw' ? 'tcp' : inbound.transport,
        };
        if (ep.effectiveSni) entry.servername = ep.effectiveSni;
        if (inbound.transport === 'ws') {
          entry['ws-opts'] = {
            path: inbound.path || '/',
            headers: ep.hostHeader ? { Host: ep.hostHeader } : {},
          };
        }
        proxies.push(entry);
      } else if (inbound.protocol === 'trojan') {
        proxies.push({
          name,
          type: 'trojan',
          server: ep.connectHost,
          port: ep.connectPort,
          password: client.secret,
          udp: true,
          sni: ep.effectiveSni || ep.connectHost,
        });
      } else if (inbound.protocol === 'hysteria') {
        proxies.push({
          name,
          type: 'hysteria2',
          server: ep.connectHost,
          port: ep.connectPort,
          password: client.secret,
          sni: ep.effectiveSni || ep.connectHost,
        });
      } else if (inbound.protocol === 'tuic') {
        proxies.push({
          name,
          type: 'tuic',
          server: ep.connectHost,
          port: ep.connectPort,
          uuid: client.id,
          password: client.secret,
          'congestion-controller': 'bbr',
          sni: ep.effectiveSni || ep.connectHost,
        });
      }
    }
  }

  const proxyLines = proxies.map((p) => `  - ${JSON.stringify(p)}`);
  const namesList = proxies.map((p) => `      - ${JSON.stringify(p.name)}`);

  return [
    'mixed-port: 7890',
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'proxies:',
    ...(proxyLines.length > 0 ? proxyLines : ['  []']),
    'proxy-groups:',
    '  - name: "FoxRouter"',
    '    type: select',
    '    proxies:',
    ...(namesList.length > 0 ? namesList : ['      - DIRECT']),
    'rules:',
    '  - GEOIP,PRIVATE,DIRECT,no-resolve',
    '  - MATCH,FoxRouter',
    '',
  ].join('\n');
}

/**
 * Formats the standard `Subscription-Userinfo` header consumed by Clash, Shadowrocket, v2rayNG, Hiddify, and Sing-box.
 */
export function buildSubscriptionUserinfoHeader(clients: V2RayClient[]): string {
  let upload = 0;
  let download = 0;
  let total = 0;
  let expireSec = 0;

  for (const c of clients) {
    upload += c.upBytes;
    download += c.downBytes;
    total += c.totalBytes;
    if (c.expiryTime > 0) {
      const sec = Math.floor(c.expiryTime / 1000);
      if (expireSec === 0 || sec < expireSec) {
        expireSec = sec;
      }
    }
  }

  const parts = [`upload=${upload}`, `download=${download}`, `total=${total}`];
  if (expireSec > 0) {
    parts.push(`expire=${expireSec}`);
  }
  return parts.join('; ');
}
