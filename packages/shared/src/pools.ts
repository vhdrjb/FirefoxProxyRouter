import { z } from 'zod';

export const UpstreamTransportSchema = z.enum(['h2', 'h3', 'h1']);
export type UpstreamTransport = z.infer<typeof UpstreamTransportSchema>;

export const IpVersionPolicySchema = z.enum([
  'auto',
  'dual',
  'ipv6_first',
  'ipv4',
  'ipv6',
]);
export type IpVersionPolicy = z.infer<typeof IpVersionPolicySchema>;

export const ProxyPoolStatusSchema = z.enum([
  'running',
  'sleeping',
  'degraded',
  'no_usable_account',
  'stopped',
]);
export type ProxyPoolStatus = z.infer<typeof ProxyPoolStatusSchema>;

/**
 * Defines a strictly isolated local SOCKS5/HTTP proxy listener inside firefox-core.
 * Default listenHost is locked to 127.0.0.1 so host VPS routes & incoming ports stay untouched.
 */
export const ProxyPoolSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(64),
  listenHost: z.literal('127.0.0.1').default('127.0.0.1'),
  listenPort: z.number().int().min(10810).max(10899),
  socksUsername: z.string().min(1),
  countryPin: z.string().max(16).default(''), // '' = Auto Recommended, 'fastest' = Auto Fastest, or ISO code 'nl', 'de', 'us'
  serverPin: z.string().default(''),
  transport: UpstreamTransportSchema.default('h2'),
  ipVersion: IpVersionPolicySchema.default('auto'),
  activeAccountId: z.string().nullable().default(null),
  status: ProxyPoolStatusSchema.default('running'),
  isDefault: z.boolean().default(false),
});
export type ProxyPool = z.infer<typeof ProxyPoolSchema>;

export const FastlyLocationSchema = z.object({
  countryCode: z.string().min(2).max(8),
  countryName: z.string().min(1),
  cityName: z.string().default(''),
  serverCount: z.number().int().positive(),
  latencyMs: z.number().nonnegative().nullable().default(null),
  recommended: z.boolean().default(false),
});
export type FastlyLocation = z.infer<typeof FastlyLocationSchema>;

export const NetworkBypassConfigSchema = z.object({
  apiRelayUrl: z.string().default(''),
  apiRelayEnabled: z.boolean().default(false),
  sharedRelayEnabled: z.boolean().default(true),
  apiRelayEch: z.enum(['on', 'require', 'off']).default('on'),
  helloSplit: z.enum(['auto', 'off', 'first-byte', 'sni', 'record']).default('auto'),
  dohServers: z.array(z.string()).default([
    'https://1.1.1.1/dns-query',
    'https://8.8.8.8/dns-query',
    'https://9.9.9.9/dns-query',
  ]),
  upstreamSocks5: z.string().default(''),
});
export type NetworkBypassConfig = z.infer<typeof NetworkBypassConfigSchema>;

export const ConnectionProbeModeSchema = z.enum(['auto', 'http', 'tcp']);
export type ConnectionProbeMode = z.infer<typeof ConnectionProbeModeSchema>;

export const ConnectionProbeRequestSchema = z.object({
  target: z.string().trim().min(1).max(2048),
  poolId: z.string().trim().min(1).default('pool-default'),
  mode: ConnectionProbeModeSchema.default('auto'),
  timeoutMs: z.number().int().min(1000).max(15000).default(7000),
});
export type ConnectionProbeRequest = z.infer<typeof ConnectionProbeRequestSchema>;

export const ConnectionProbeStepSchema = z.object({
  step: z.string().min(1),
  status: z.enum(['ok', 'warn', 'blocked', 'error']),
  latencyMs: z.number().nonnegative().nullable().default(null),
  detail: z.string(),
});
export type ConnectionProbeStep = z.infer<typeof ConnectionProbeStepSchema>;

export const ConnectionProbeResultSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  inputTarget: z.string(),
  normalizedTarget: z.string(),
  scheme: z.enum(['http', 'https', 'tcp']),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  path: z.string(),
  poolId: z.string(),
  poolListenAddr: z.string(),
  mozillaPortAllowed: z.boolean(),
  routingDecision: z.enum([
    'firefox_chain',
    'blocked_ssrf',
    'blocked_non_web_port',
    'fallback_direct_vps',
    'fallback_warp',
    'fallback_custom_socks',
  ]),
  outboundTag: z.string(),
  activeAccountEmail: z.string().nullable().default(null),
  exitIp: z.string().nullable().default(null),
  exitCountry: z.string().nullable().default(null),
  exitCity: z.string().nullable().default(null),
  statusCode: z.number().int().nullable().default(null),
  statusText: z.string().nullable().default(null),
  tlsVersion: z.string().nullable().default(null),
  contentType: z.string().nullable().default(null),
  responseSnippet: z.string().nullable().default(null),
  totalLatencyMs: z.number().nonnegative(),
  error: z.string().nullable().default(null),
  steps: z.array(ConnectionProbeStepSchema),
});
export type ConnectionProbeResult = z.infer<typeof ConnectionProbeResultSchema>;

