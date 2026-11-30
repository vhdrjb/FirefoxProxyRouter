import { z } from 'zod';
import {
  StreamSecuritySchema,
  StreamTransportSchema,
  V2RayProtocolSchema,
} from './v2ray.js';

export const XuiSchemaVersionSchema = z.enum(['v2', 'v3']);
export type XuiSchemaVersion = z.infer<typeof XuiSchemaVersionSchema>;

export const TunnelCompatibilityBadgeSchema = z.enum([
  'tunnel_compatible',
  'direct_or_dns_only',
]);
export type TunnelCompatibilityBadge = z.infer<typeof TunnelCompatibilityBadgeSchema>;

export const MigrationModeSchema = z.enum(['mirror', 'merge']);
export type MigrationMode = z.infer<typeof MigrationModeSchema>;

export const MissingTlsCertItemSchema = z.object({
  inboundId: z.number().int(),
  inboundRemark: z.string(),
  sni: z.string(),
  certificateFilePath: z.string(),
  keyFilePath: z.string(),
  existsOnHost: z.boolean(),
});
export type MissingTlsCertItem = z.infer<typeof MissingTlsCertItemSchema>;

export const MigratedInboundPreviewSchema = z.object({
  sourceId: z.number().int(),
  remark: z.string(),
  tag: z.string(),
  port: z.number().int().min(1).max(65535),
  listen: z.string(),
  protocol: V2RayProtocolSchema,
  transport: StreamTransportSchema,
  security: StreamSecuritySchema,
  enable: z.boolean(),
  clientCount: z.number().int().nonnegative(),
  upBytes: z.number().int().nonnegative(),
  downBytes: z.number().int().nonnegative(),
  tunnelCompatibility: TunnelCompatibilityBadgeSchema,
  tunnelCompatibilityReason: z.string(),
  hasPortConflict: z.boolean(),
  preserveKeysSummary: z.string(),
});
export type MigratedInboundPreview = z.infer<typeof MigratedInboundPreviewSchema>;

export const LegacySubscriptionConfigSchema = z.object({
  subEnable: z.boolean(),
  subPort: z.number().int().nullable(),
  subPath: z.string(),
  subJsonPath: z.string().default(''),
  subDomain: z.string().default(''),
  subEncrypt: z.boolean().default(false),
});
export type LegacySubscriptionConfig = z.infer<typeof LegacySubscriptionConfigSchema>;

export const XuiMigrationPreviewSchema = z.object({
  previewId: z.string().min(1),
  sourceFilename: z.string().min(1),
  fileSizeBytes: z.number().int().positive(),
  detectedSchemaVersion: XuiSchemaVersionSchema,
  totalInbounds: z.number().int().nonnegative(),
  totalClients: z.number().int().nonnegative(),
  totalPreservedTrafficBytes: z.number().int().nonnegative(),
  tunnelCompatibleCount: z.number().int().nonnegative(),
  directRequiredCount: z.number().int().nonnegative(),
  inbounds: z.array(MigratedInboundPreviewSchema),
  tlsCertRequirements: z.array(MissingTlsCertItemSchema),
  subscriptionConfig: LegacySubscriptionConfigSchema,
  warnings: z.array(z.string()),
  scannedAt: z.string().datetime(),
});
export type XuiMigrationPreview = z.infer<typeof XuiMigrationPreviewSchema>;

export const ExecuteMigrationInputSchema = z.object({
  previewId: z.string().min(1),
  mode: MigrationModeSchema.default('merge'),
  selectedInboundSourceIds: z.array(z.number().int()).min(1),
  targetPoolId: z.string().default('pool-default'),
  preserveSubscriptionPath: z.boolean().default(true),
  autoWrapCompatibleInCloudflareTunnel: z.boolean().default(false),
  portOverrides: z.record(z.string(), z.number().int().min(1).max(65535)).default({}),
});
export type ExecuteMigrationInput = z.infer<typeof ExecuteMigrationInputSchema>;
