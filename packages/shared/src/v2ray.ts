import { z } from 'zod';

/**
 * Mozilla Fastly proxy allowed ports:
 * TCP: 80, 443, 8080, 8443
 * UDP: 80, 443, 3478, 8080, 8443, 49152-65534
 */
export const MOZILLA_ALLOWED_TCP_PORTS = '80,443,8080,8443' as const;
export const MOZILLA_ALLOWED_UDP_PORTS = '80,443,3478,8080,8443,49152-65534' as const;

/** All inbound protocols supported by 3x-ui */
export const V2RayProtocolSchema = z.enum([
  'vless',
  'vmess',
  'trojan',
  'shadowsocks',
  'wireguard',
  'amneziawg',
  'hysteria',
  'tuic',
  'mtproto',
  'mixed',
  'http',
  'tunnel',
]);
export type V2RayProtocol = z.infer<typeof V2RayProtocolSchema>;

export const StreamTransportSchema = z.enum([
  'tcp',
  'ws',
  'grpc',
  'httpupgrade',
  'xhttp',
  'kcp',
  'quic',
  'raw',
]);
export type StreamTransport = z.infer<typeof StreamTransportSchema>;

export const StreamSecuritySchema = z.enum(['none', 'tls', 'reality']);
export type StreamSecurity = z.infer<typeof StreamSecuritySchema>;

/** Cloudflare Tunnel HTTP reverse proxy supports HTTP-based multiplexed transports */
export const CLOUDFLARE_TUNNEL_TRANSPORTS: readonly StreamTransport[] = [
  'ws',
  'xhttp',
  'httpupgrade',
  'grpc',
] as const;

export const NonWebPortModeSchema = z.enum([
  'strict_block',
  'direct_vps',
  'warp_fallback',
  'custom_socks',
]);
export type NonWebPortMode = z.infer<typeof NonWebPortModeSchema>;

export const NonWebPortPolicySchema = z.object({
  mode: NonWebPortModeSchema.default('strict_block'),
  blockAds: z.boolean().default(true),
  blockPrivateRanges: z.boolean().default(true),
  customSocksHost: z.string().default('127.0.0.1'),
  customSocksPort: z.number().int().min(1).max(65535).default(40000),
  customSocksUsername: z.string().default(''),
  customSocksPassword: z.string().default(''),
  warpEndpoint: z.string().default('engage.cloudflareclient.com:2408'),
});
export type NonWebPortPolicy = z.infer<typeof NonWebPortPolicySchema>;

export const V2RayClientSchema = z.object({
  id: z.string().min(1), // UUID, password, or peer ID
  inboundId: z.number().int().positive(),
  email: z.string().min(1),
  secret: z.string().min(1), // UUID for VLESS/VMess/TUIC, password for Trojan/SS/HY2, secretKey for WG
  flow: z.string().default(''), // e.g. xtls-rprx-vision
  subId: z.string().min(1),
  tgId: z.string().default(''),
  upBytes: z.number().int().nonnegative().default(0),
  downBytes: z.number().int().nonnegative().default(0),
  totalBytes: z.number().int().nonnegative().default(0), // 0 = unlimited
  expiryTime: z.number().int().nonnegative().default(0), // epoch ms, 0 = never
  limitIp: z.number().int().nonnegative().default(0),
  resetDays: z.number().int().nonnegative().default(0),
  enable: z.boolean().default(true),
  online: z.boolean().default(false),
});
export type V2RayClient = z.infer<typeof V2RayClientSchema>;

export const InboundCloudflareExposureSchema = z.enum([
  'off',
  'tunnel',
  'cdn',
]);
export type InboundCloudflareExposure = z.infer<typeof InboundCloudflareExposureSchema>;

export const V2RayInboundSchema = z.object({
  id: z.number().int().positive(),
  remark: z.string().min(1),
  tag: z.string().min(1),
  enable: z.boolean().default(true),
  listen: z.string().default('0.0.0.0'),
  port: z.number().int().min(1).max(65535),
  protocol: V2RayProtocolSchema,
  transport: StreamTransportSchema.default('tcp'),
  security: StreamSecuritySchema.default('none'),
  path: z.string().default('/'),
  serviceName: z.string().default(''),
  sni: z.string().default(''),
  realityPublicKey: z.string().default(''),
  realityShortId: z.string().default(''),
  realityDest: z.string().default(''),
  targetPoolId: z.string().default('pool-default'),
  cloudflareExposure: InboundCloudflareExposureSchema.default('off'),
  cloudflareHostname: z.string().default(''),
  upBytes: z.number().int().nonnegative().default(0),
  downBytes: z.number().int().nonnegative().default(0),
  totalBytes: z.number().int().nonnegative().default(0),
  expiryTime: z.number().int().nonnegative().default(0),
  clients: z.array(V2RayClientSchema).default([]),
  rawSettingsJson: z.string().default('{}'),
  rawStreamSettingsJson: z.string().default('{}'),
  rawSniffingJson: z.string().default('{"enabled":true,"destOverride":["http","tls","quic","fakedns"]}'),
});
export type V2RayInbound = z.infer<typeof V2RayInboundSchema>;
