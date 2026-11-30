import { z } from 'zod';

export const CloudflareModeSchema = z.enum([
  'off',
  'tunnel',
  'cdn_origin_lock',
]);
export type CloudflareMode = z.infer<typeof CloudflareModeSchema>;

export const TunnelHealthStatusSchema = z.enum([
  'disconnected',
  'connecting',
  'healthy',
  'degraded',
  'error',
]);
export type TunnelHealthStatus = z.infer<typeof TunnelHealthStatusSchema>;

export const CloudflareTunnelRouteSchema = z.object({
  id: z.string().min(1),
  serviceType: z.enum(['panel', 'subscription', 'v2ray_inbound']),
  hostname: z.string().min(3),
  pathPrefix: z.string().default(''),
  localTargetUrl: z.string().min(1), // e.g., http://127.0.0.1:24001
  http2Origin: z.boolean().default(false), // true for gRPC inbounds
  inboundId: z.number().int().nullable().default(null),
  enabled: z.boolean().default(true),
});
export type CloudflareTunnelRoute = z.infer<typeof CloudflareTunnelRouteSchema>;

export const CloudflareConfigSchema = z.object({
  mode: CloudflareModeSchema.default('off'),
  rootDomain: z.string().default(''),
  tunnelId: z.string().default(''),
  tunnelName: z.string().default('foxrouter-vps-tunnel'),
  hasTunnelToken: z.boolean().default(false),
  hasApiToken: z.boolean().default(false),
  accountId: z.string().default(''),
  zoneId: z.string().default(''),
  tunnelStatus: TunnelHealthStatusSchema.default('disconnected'),
  connectedEdgePops: z.array(z.string()).default([]),
  panelHostname: z.string().default(''),
  subHostname: z.string().default(''),
  cleanIps: z.array(z.string()).default([]),
  authenticatedOriginPulls: z.boolean().default(true),
  vpsIpHiddenVerified: z.boolean().default(false),
  routes: z.array(CloudflareTunnelRouteSchema).default([]),
});
export type CloudflareConfig = z.infer<typeof CloudflareConfigSchema>;
