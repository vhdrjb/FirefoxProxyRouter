import { z } from 'zod';

/** Default Mozilla Firefox VPN monthly limit per account: 50 GiB */
export const FIREFOX_DEFAULT_QUOTA_BYTES = 50 * 1024 * 1024 * 1024;

export const FirefoxAccountStatusSchema = z.enum([
  'active',
  'ready',
  'cooldown',
  'quota_exhausted',
  'needs_reauth',
  'disabled',
]);
export type FirefoxAccountStatus = z.infer<typeof FirefoxAccountStatusSchema>;

export const FirefoxAccountSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  status: FirefoxAccountStatusSchema,
  usedBytes: z.number().int().nonnegative(),
  limitBytes: z.number().int().positive().default(FIREFOX_DEFAULT_QUOTA_BYTES),
  unlimited: z.boolean().default(false),
  resetAt: z.string().datetime().nullable().default(null),
  poolId: z.string().min(1).default('pool-default'),
  priority: z.number().int().nonnegative(),
  enabled: z.boolean().default(true),
  lastLatencyMs: z.number().nonnegative().nullable().default(null),
  exitIp: z.string().nullable().default(null),
  exitCountry: z.string().nullable().default(null),
  exitCity: z.string().nullable().default(null),
  failureCode: z.string().nullable().default(null),
  notes: z.string().default(''),
  tags: z.array(z.string()).default([]),
  updatedAt: z.string().datetime(),
});
export type FirefoxAccount = z.infer<typeof FirefoxAccountSchema>;

export const WiseSwitchStrategySchema = z.enum([
  'capacity_only',
  'waterfall',
  'earliest_reset',
  'balanced',
]);
export type WiseSwitchStrategy = z.infer<typeof WiseSwitchStrategySchema>;

export const WiseSwitchPolicySchema = z.object({
  thresholdPercent: z.number().min(50).max(100).default(100),
  strategy: WiseSwitchStrategySchema.default('capacity_only'),
  balancedRotationGb: z.number().min(1).max(45).default(5),
  autoRecoverOnReset: z.boolean().default(true),
  allowLastAccountTo100Percent: z.boolean().default(true),
  lowPoolAlertGb: z.number().nonnegative().default(20),
  cooldownMinutesOnTransientError: z.number().int().min(1).max(1440).default(15),
});
export type WiseSwitchPolicy = z.infer<typeof WiseSwitchPolicySchema>;

export const SwitchReasonSchema = z.enum([
  'threshold_reached',
  'quota_exhausted',
  'earliest_reset_optimization',
  'balanced_slice_rotation',
  'manual_override',
  'initial_assignment',
  'auth_failure',
  'upstream_error',
  'account_disabled',
]);
export type SwitchReason = z.infer<typeof SwitchReasonSchema>;

export const SwitchEventSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime(),
  poolId: z.string().min(1),
  fromAccountId: z.string().nullable(),
  fromEmail: z.string().nullable(),
  toAccountId: z.string().min(1),
  toEmail: z.string().email(),
  reason: SwitchReasonSchema,
  activeQuotaPercent: z.number().min(0).max(100),
  switchDurationMs: z.number().nonnegative(),
});
export type SwitchEvent = z.infer<typeof SwitchEventSchema>;

export const SignInChallengeStateSchema = z.enum([
  'starting',
  'email_code',
  'totp',
  'unblock_code',
  'captcha',
  'completed',
  'failed',
]);
export type SignInChallengeState = z.infer<typeof SignInChallengeStateSchema>;

export const SignInSessionSchema = z.object({
  sessionId: z.string().min(1),
  email: z.string().email(),
  state: SignInChallengeStateSchema,
  promptMessage: z.string().nullable().default(null),
  captchaImageUrl: z.string().nullable().default(null),
  accountId: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
});
export type SignInSession = z.infer<typeof SignInSessionSchema>;

export const BulkAccountEntryInputSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  poolId: z.string().default('pool-default'),
  tags: z.array(z.string()).default([]),
});
export type BulkAccountEntryInput = z.infer<typeof BulkAccountEntryInputSchema>;
