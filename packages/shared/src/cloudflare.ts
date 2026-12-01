import { z } from 'zod';

export const CloudflareModeSchema = z.enum(['off', 'direct_dns']);
export type CloudflareMode = z.infer<typeof CloudflareModeSchema>;

/** DNS-only Cloudflare settings. The public VPS IPv4 is intentionally exposed by this mode. */
export const CloudflareConfigSchema = z.object({
  mode: CloudflareModeSchema.default('off'),
  rootDomain: z.string().default(''),
  hasApiToken: z.boolean().default(false),
  zoneId: z.string().default(''),
  panelHostname: z.string().default(''),
  subHostname: z.string().default(''),
  publicIp: z.string().default(''),
  dnsOnly: z.literal(true).default(true),
});
export type CloudflareConfig = z.infer<typeof CloudflareConfigSchema>;
