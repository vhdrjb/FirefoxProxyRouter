import { z } from 'zod';
import { SwitchEventSchema } from './accounts.js';

export const VpsSystemHealthSchema = z.object({
  cpuPercent: z.number().min(0).max(100),
  memoryUsedBytes: z.number().int().nonnegative(),
  memoryTotalBytes: z.number().int().positive(),
  uptimeSeconds: z.number().nonnegative(),
  loadAvg1m: z.number().nonnegative(),
  tcpBbrEnabled: z.boolean(),
  osRelease: z.string(),
});
export type VpsSystemHealth = z.infer<typeof VpsSystemHealthSchema>;

export const PoolCapacitySummarySchema = z.object({
  totalAccounts: z.number().int().nonnegative(),
  healthyAccounts: z.number().int().nonnegative(),
  totalLimitBytes: z.number().int().nonnegative(),
  totalUsedBytes: z.number().int().nonnegative(),
  totalRemainingBytes: z.number().int().nonnegative(),
  burnRateBytesPerDay: z.number().nonnegative(),
  estimatedDepletionDays: z.number().nonnegative().nullable(),
});
export type PoolCapacitySummary = z.infer<typeof PoolCapacitySummarySchema>;

export const LiveTelemetryFrameSchema = z.object({
  timestamp: z.string().datetime(),
  upBps: z.number().nonnegative(),
  downBps: z.number().nonnegative(),
  activeConnections: z.number().int().nonnegative(),
  onlineV2RayClients: z.number().int().nonnegative(),
  activeAccountId: z.string().nullable(),
  activeAccountEmail: z.string().nullable(),
  activeAccountQuotaPercent: z.number().min(0).max(100),
  exitIp: z.string().nullable(),
  exitCountryCode: z.string().nullable(),
  exitCity: z.string().nullable(),
  exitLatencyMs: z.number().nonnegative().nullable(),
  cloudflareStealthActive: z.boolean(),
  poolSummary: PoolCapacitySummarySchema,
  vpsHealth: VpsSystemHealthSchema,
});
export type LiveTelemetryFrame = z.infer<typeof LiveTelemetryFrameSchema>;

export const HistoryTimeframeSchema = z.enum(['1h', '24h', '7d', '30d']);
export type HistoryTimeframe = z.infer<typeof HistoryTimeframeSchema>;

export const HistoricalUsagePointSchema = z.object({
  timestamp: z.string().datetime(),
  firefoxUpBytes: z.number().nonnegative(),
  firefoxDownBytes: z.number().nonnegative(),
  v2rayUpBytes: z.number().nonnegative(),
  v2rayDownBytes: z.number().nonnegative(),
  activeConnectionsPeak: z.number().int().nonnegative(),
});
export type HistoricalUsagePoint = z.infer<typeof HistoricalUsagePointSchema>;

export const HistoricalSeriesResponseSchema = z.object({
  timeframe: HistoryTimeframeSchema,
  points: z.array(HistoricalUsagePointSchema),
  switchEvents: z.array(SwitchEventSchema),
});
export type HistoricalSeriesResponse = z.infer<typeof HistoricalSeriesResponseSchema>;
