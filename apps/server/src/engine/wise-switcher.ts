import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  BulkAccountEntryInput,
  FirefoxAccount,
  SwitchEvent,
  SwitchReason,
  WiseSwitchPolicy,
} from '@foxrouter/shared';
import type { FirefoxCoreBridge } from '../bridges/firefox-core.bridge.js';
import type { DatabaseContext, SettingsRepository } from '../db/index.js';
import { bulkAccountQueue, firefoxAccountsMeta, switchEvents } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/vault.js';

const GIB_BYTES = 1024 * 1024 * 1024;

export interface SwitchDecision {
  shouldSwitch: boolean;
  targetAccount: FirefoxAccount | null;
  reason: SwitchReason | null;
  lastStandingOverride: boolean;
  activeQuotaPercent: number;
}

/**
 * Pure, deterministic Wise-Switching policy evaluator.
 * Evaluates a pool's accounts under the configured strategy:
 * - `waterfall`: strict user priority order (#0 -> #1 -> #2)
 * - `earliest_reset`: consumes healthy accounts whose monthly Mozilla reset date arrives soonest
 * - `capacity_only`: uses an account until its quota is exhausted, then selects the next healthy account
 * - `balanced`: rotates healthy accounts every `balancedRotationGb` slice
 *
 * Enforces the configured Soft Quota Threshold for the proactive strategies and Last-Standing Account Override (up to 100%).
 */
export function evaluatePoolSwitchDecision(params: {
  accounts: FirefoxAccount[];
  activeAccountId: string | null;
  policy: WiseSwitchPolicy;
  activeSliceBaselineBytes?: number;
  nowMs?: number;
}): SwitchDecision {
  const {
    accounts,
    activeAccountId,
    policy,
    activeSliceBaselineBytes = 0,
    nowMs = Date.now(),
  } = params;

  const thresholdRatio = policy.thresholdPercent / 100;

  const isStandbyHealthy = (acc: FirefoxAccount): boolean => {
    if (!acc.enabled) return false;
    if (acc.status === 'disabled' || acc.status === 'needs_reauth' || acc.status === 'cooldown') {
      return false;
    }
    if (acc.unlimited) return true;
    const ratio = acc.limitBytes > 0 ? acc.usedBytes / acc.limitBytes : 1;
    // Capacity-only mode can use standby accounts right up to (but not including) exhaustion.
    const candidateThreshold = policy.strategy === 'capacity_only' ? 1 : thresholdRatio;
    return ratio < candidateThreshold && acc.usedBytes < acc.limitBytes;
  };

  const sortStandbyCandidates = (candidates: FirefoxAccount[]): FirefoxAccount[] => {
    const copy = [...candidates];
    if (policy.strategy === 'earliest_reset') {
      copy.sort((a, b) => {
        const aReset = a.resetAt ? new Date(a.resetAt).getTime() : Number.MAX_SAFE_INTEGER;
        const bReset = b.resetAt ? new Date(b.resetAt).getTime() : Number.MAX_SAFE_INTEGER;
        // Future resets soonest first; tie-break by priority
        const aFuture = aReset > nowMs ? aReset : Number.MAX_SAFE_INTEGER;
        const bFuture = bReset > nowMs ? bReset : Number.MAX_SAFE_INTEGER;
        if (aFuture !== bFuture) return aFuture - bFuture;
        return a.priority - b.priority;
      });
      return copy;
    }

    if (policy.strategy === 'balanced') {
      copy.sort((a, b) => {
        const aRatio = a.limitBytes > 0 ? a.usedBytes / a.limitBytes : 1;
        const bRatio = b.limitBytes > 0 ? b.usedBytes / b.limitBytes : 1;
        if (Math.abs(aRatio - bRatio) > 0.001) return aRatio - bRatio;
        return a.priority - b.priority;
      });
      return copy;
    }

    // Default: waterfall priority order
    copy.sort((a, b) => a.priority - b.priority);
    return copy;
  };

  const active = activeAccountId ? accounts.find((a) => a.id === activeAccountId) ?? null : null;
  const activeQuotaPercent =
    active && !active.unlimited && active.limitBytes > 0
      ? Math.min(100, Math.round((active.usedBytes / active.limitBytes) * 10000) / 100)
      : 0;

  const standbyPool = sortStandbyCandidates(
    accounts.filter((a) => a.id !== activeAccountId && isStandbyHealthy(a)),
  );
  const topCandidate = standbyPool[0] ?? null;

  // Case 1: No active account currently assigned
  if (!active) {
    const allHealthy = sortStandbyCandidates(accounts.filter(isStandbyHealthy));
    if (allHealthy[0]) {
      return {
        shouldSwitch: true,
        targetAccount: allHealthy[0],
        reason:
          policy.strategy === 'earliest_reset'
            ? 'earliest_reset_optimization'
            : 'initial_assignment',
        lastStandingOverride: false,
        activeQuotaPercent: 0,
      };
    }
    return {
      shouldSwitch: false,
      targetAccount: null,
      reason: null,
      lastStandingOverride: false,
      activeQuotaPercent: 0,
    };
  }

  // Case 2: Active account was disabled or hit auth/upstream error
  if (!active.enabled || active.status === 'disabled') {
    return {
      shouldSwitch: topCandidate !== null,
      targetAccount: topCandidate,
      reason: topCandidate ? 'account_disabled' : null,
      lastStandingOverride: false,
      activeQuotaPercent,
    };
  }
  if (active.status === 'needs_reauth') {
    return {
      shouldSwitch: topCandidate !== null,
      targetAccount: topCandidate,
      reason: topCandidate ? 'auth_failure' : null,
      lastStandingOverride: false,
      activeQuotaPercent,
    };
  }
  if (active.status === 'cooldown') {
    return {
      shouldSwitch: topCandidate !== null,
      targetAccount: topCandidate,
      reason: topCandidate ? 'upstream_error' : null,
      lastStandingOverride: false,
      activeQuotaPercent,
    };
  }

  // Case 3: Hard 100% quota exhaustion
  if (
    !active.unlimited &&
    (active.status === 'quota_exhausted' || active.usedBytes >= active.limitBytes)
  ) {
    return {
      shouldSwitch: topCandidate !== null,
      targetAccount: topCandidate,
      reason: topCandidate ? 'quota_exhausted' : null,
      lastStandingOverride: false,
      activeQuotaPercent: 100,
    };
  }

  // Case 4: Optional proactive Soft Quota Threshold crossed (e.g. >= 94% = 47.0 GiB)
  if (
    policy.strategy !== 'capacity_only' &&
    !active.unlimited &&
    activeQuotaPercent >= policy.thresholdPercent
  ) {
    if (topCandidate) {
      return {
        shouldSwitch: true,
        targetAccount: topCandidate,
        reason: 'threshold_reached',
        lastStandingOverride: false,
        activeQuotaPercent,
      };
    }
    // Last-Standing Account Override: keep active account running to 100% when no standby exists!
    if (policy.allowLastAccountTo100Percent) {
      return {
        shouldSwitch: false,
        targetAccount: null,
        reason: null,
        lastStandingOverride: true,
        activeQuotaPercent,
      };
    }
  }

  // Case 5: Strategy-driven proactive optimization
  if (policy.strategy === 'earliest_reset' && topCandidate && topCandidate.resetAt) {
    const activeReset = active.resetAt
      ? new Date(active.resetAt).getTime()
      : Number.MAX_SAFE_INTEGER;
    const candidateReset = new Date(topCandidate.resetAt).getTime();
    // Switch if standby resets at least 6 hours sooner than current active
    if (candidateReset > nowMs && candidateReset + 6 * 3600 * 1000 < activeReset) {
      return {
        shouldSwitch: true,
        targetAccount: topCandidate,
        reason: 'earliest_reset_optimization',
        lastStandingOverride: false,
        activeQuotaPercent,
      };
    }
  }

  if (policy.strategy === 'balanced' && topCandidate) {
    const sliceBytes = policy.balancedRotationGb * GIB_BYTES;
    const consumedInCurrentSlice = Math.max(0, active.usedBytes - activeSliceBaselineBytes);
    if (consumedInCurrentSlice >= sliceBytes) {
      return {
        shouldSwitch: true,
        targetAccount: topCandidate,
        reason: 'balanced_slice_rotation',
        lastStandingOverride: false,
        activeQuotaPercent,
      };
    }
  }

  return {
    shouldSwitch: false,
    targetAccount: null,
    reason: null,
    lastStandingOverride: false,
    activeQuotaPercent,
  };
}

export class WiseSwitcherSupervisor extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private readonly sliceBaselines = new Map<string, number>();
  private bulkWorkerRunning = false;

  constructor(
    private readonly dbContext: DatabaseContext,
    private readonly settingsRepo: SettingsRepository,
    private readonly coreBridge: FirefoxCoreBridge,
  ) {
    super();
  }

  start(intervalMs = 3000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.reconcileAllPools().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Merges `foxrouter-core` account telemetry with SQLite user metadata
   * (pool assignment, drag-and-drop priority, notes, tags, enabled state).
   */
  async getMergedAccounts(): Promise<FirefoxAccount[]> {
    const coreAccounts = await this.coreBridge.listAccounts();
    const metaRows = this.dbContext.db.select().from(firefoxAccountsMeta).all();
    const metaById = new Map(metaRows.map((r) => [r.accountId, r]));

    const nowIso = new Date().toISOString();
    const merged: FirefoxAccount[] = [];

    for (let i = 0; i < coreAccounts.length; i++) {
      const core = coreAccounts[i]!;
      const meta = metaById.get(core.id);

      if (!meta) {
        this.dbContext.db
          .insert(firefoxAccountsMeta)
          .values({
            accountId: core.id,
            email: core.email,
            poolId: core.poolId || 'pool-default',
            priority: core.priority ?? i,
            enabled: core.enabled,
            notes: core.notes ?? '',
            tagsJson: JSON.stringify(core.tags ?? []),
            lastObservedUsedBytes: core.usedBytes,
            lastObservedLimitBytes: core.limitBytes,
            resetAt: core.resetAt,
            cooldownUntil: null,
            updatedAt: nowIso,
          })
          .onConflictDoNothing()
          .run();

        merged.push(core);
      } else {
        this.dbContext.db
          .update(firefoxAccountsMeta)
          .set({
            email: core.email,
            lastObservedUsedBytes: core.usedBytes,
            lastObservedLimitBytes: core.limitBytes,
            resetAt: core.resetAt ?? meta.resetAt,
            updatedAt: nowIso,
          })
          .where(eq(firefoxAccountsMeta.accountId, core.id))
          .run();

        let parsedTags: string[] = [];
        try {
          parsedTags = JSON.parse(meta.tagsJson) as string[];
        } catch {
          parsedTags = [];
        }

        merged.push({
          ...core,
          poolId: meta.poolId,
          priority: meta.priority,
          enabled: meta.enabled,
          status: meta.enabled ? core.status : 'disabled',
          notes: meta.notes,
          tags: parsedTags,
          resetAt: core.resetAt ?? meta.resetAt ?? null,
        });
      }
    }

    merged.sort((a, b) => a.priority - b.priority);
    return merged;
  }

  /**
   * Runs one full Wise-Switch + Monthly-Reset Auto-Heal cycle across all pools.
   */
  async reconcileAllPools(nowMs = Date.now()): Promise<SwitchEvent[]> {
    const policy = this.settingsRepo.getWiseSwitchPolicy();
    let accounts = await this.getMergedAccounts();

    // Step 1: Monthly Reset Auto-Heal Watcher
    if (policy.autoRecoverOnReset) {
      let healedAny = false;
      for (const acc of accounts) {
        if (acc.resetAt && new Date(acc.resetAt).getTime() <= nowMs && acc.usedBytes > 0) {
          try {
            await this.coreBridge.refreshAccountQuota(acc.id);
            healedAny = true;
          } catch {
            // Ignore transient Guardian network failure; will retry next cycle
          }
        }
      }
      if (healedAny) {
        accounts = await this.getMergedAccounts();
      }
    }

    // Step 2: Group accounts by poolId and evaluate switching policy
    const coreStatus = await this.coreBridge.getStatus();
    const activeByPool = new Map<string, string | null>();
    for (const p of coreStatus.pools) {
      activeByPool.set(p.id, p.activeAccountId);
    }

    const poolIds = new Set<string>(['pool-default', ...accounts.map((a) => a.poolId)]);
    const emittedEvents: SwitchEvent[] = [];

    for (const poolId of poolIds) {
      const poolAccounts = accounts.filter((a) => a.poolId === poolId);
      if (poolAccounts.length === 0) continue;

      const currentActiveId =
        activeByPool.get(poolId) ??
        poolAccounts.find((a) => a.status === 'active')?.id ??
        null;

      if (currentActiveId && !this.sliceBaselines.has(`${poolId}:${currentActiveId}`)) {
        const cur = poolAccounts.find((a) => a.id === currentActiveId);
        if (cur) {
          this.sliceBaselines.set(`${poolId}:${currentActiveId}`, cur.usedBytes);
        }
      }

      const baseline = currentActiveId
        ? (this.sliceBaselines.get(`${poolId}:${currentActiveId}`) ?? 0)
        : 0;

      const decision = evaluatePoolSwitchDecision({
        accounts: poolAccounts,
        activeAccountId: currentActiveId,
        policy,
        activeSliceBaselineBytes: baseline,
        nowMs,
      });

      if (decision.shouldSwitch && decision.targetAccount && decision.reason) {
        const evt = await this.executeSwitch({
          poolId,
          fromAccount: poolAccounts.find((a) => a.id === currentActiveId) ?? null,
          toAccount: decision.targetAccount,
          reason: decision.reason,
          activeQuotaPercent: decision.activeQuotaPercent,
        });
        emittedEvents.push(evt);
      }
    }

    return emittedEvents;
  }

  async manualSwitch(poolId: string, toAccountId: string): Promise<SwitchEvent> {
    const accounts = await this.getMergedAccounts();
    const target = accounts.find((a) => a.id === toAccountId);
    if (!target) {
      throw new Error(`Account ${toAccountId} not found`);
    }
    const coreStatus = await this.coreBridge.getStatus();
    const poolSnap = coreStatus.pools.find((p) => p.id === poolId);
    const fromAcc =
      accounts.find((a) => a.id === poolSnap?.activeAccountId) ??
      accounts.find((a) => a.poolId === poolId && a.status === 'active') ??
      null;

    const fromPct =
      fromAcc && fromAcc.limitBytes > 0
        ? Math.min(100, Math.round((fromAcc.usedBytes / fromAcc.limitBytes) * 10000) / 100)
        : 0;

    return this.executeSwitch({
      poolId,
      fromAccount: fromAcc,
      toAccount: target,
      reason: 'manual_override',
      activeQuotaPercent: fromPct,
    });
  }

  async reorderAccounts(orderedIds: string[], poolId = 'pool-default'): Promise<void> {
    const nowIso = new Date().toISOString();
    for (let idx = 0; idx < orderedIds.length; idx++) {
      const id = orderedIds[idx]!;
      this.dbContext.db
        .update(firefoxAccountsMeta)
        .set({ priority: idx, poolId, updatedAt: nowIso })
        .where(eq(firefoxAccountsMeta.accountId, id))
        .run();
      await this.coreBridge.updateAccountMeta(id, { priority: idx, poolId });
    }
  }

  listSwitchEvents(limit = 100): SwitchEvent[] {
    const rows = this.dbContext.db
      .select()
      .from(switchEvents)
      .orderBy(desc(switchEvents.timestamp))
      .limit(limit)
      .all();

    return rows.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      poolId: r.poolId,
      fromAccountId: r.fromAccountId ?? null,
      fromEmail: r.fromEmail ?? null,
      toAccountId: r.toAccountId,
      toEmail: r.toEmail,
      reason: r.reason as SwitchReason,
      activeQuotaPercent: r.activeQuotaPercent,
      switchDurationMs: r.switchDurationMs,
    }));
  }

  /**
   * Enqueues bulk `email:password` entries (AES-256-GCM encrypted in SQLite)
   * and triggers sequential onboarding withOTP/TOTP challenge awareness.
   */
  async enqueueBulkAccounts(entries: BulkAccountEntryInput[]): Promise<Array<{ id: string; email: string; status: string }>> {
    const nowIso = new Date().toISOString();
    const inserted: Array<{ id: string; email: string; status: string }> = [];

    for (const entry of entries) {
      const id = `bq-${randomUUID().slice(0, 12)}`;
      this.dbContext.db
        .insert(bulkAccountQueue)
        .values({
          id,
          email: entry.email,
          encryptedPassword: encryptSecret(entry.password, this.dbContext.masterKey),
          poolId: entry.poolId || 'pool-default',
          status: 'queued',
          challengeType: null,
          signInSessionId: null,
          errorText: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .run();
      inserted.push({ id, email: entry.email, status: 'queued' });
    }

    await this.processBulkQueueOnce();
    return this.getBulkQueueStatus();
  }

  getBulkQueueStatus(): Array<{
    id: string;
    email: string;
    poolId: string;
    status: string;
    challengeType: string | null;
    signInSessionId: string | null;
    errorText: string | null;
  }> {
    return this.dbContext.db
      .select()
      .from(bulkAccountQueue)
      .all()
      .map((r) => ({
        id: r.id,
        email: r.email,
        poolId: r.poolId,
        status: r.status,
        challengeType: r.challengeType,
        signInSessionId: r.signInSessionId,
        errorText: r.errorText,
      }));
  }

  markBulkSessionCompleted(signInSessionId: string): void {
    const nowIso = new Date().toISOString();
    this.dbContext.db
      .update(bulkAccountQueue)
      .set({
        status: 'completed',
        challengeType: null,
        errorText: null,
        updatedAt: nowIso,
      })
      .where(eq(bulkAccountQueue.signInSessionId, signInSessionId))
      .run();
  }

  /** Removes a single bulk queue row (used by Panel "Cancel / Dismiss"). */
  removeBulkQueueItem(id: string): boolean {
    const before = this.dbContext.db
      .select({ id: bulkAccountQueue.id })
      .from(bulkAccountQueue)
      .where(eq(bulkAccountQueue.id, id))
      .get();
    if (!before) return false;
    this.dbContext.db.delete(bulkAccountQueue).where(eq(bulkAccountQueue.id, id)).run();
    return true;
  }

  /** Clears finished / failed bulk rows so the Panel only shows actionable entries. */
  clearFinishedBulkQueueEntries(): number {
    const rows = this.dbContext.db.select().from(bulkAccountQueue).all();
    const removable = rows.filter(
      (r) => r.status === 'completed' || r.status === 'failed',
    );
    for (const r of removable) {
      this.dbContext.db.delete(bulkAccountQueue).where(eq(bulkAccountQueue.id, r.id)).run();
    }
    return removable.length;
  }

  async processBulkQueueOnce(): Promise<void> {
    if (this.bulkWorkerRunning) return;
    this.bulkWorkerRunning = true;
    try {
      const queued = this.dbContext.db
        .select()
        .from(bulkAccountQueue)
        .where(eq(bulkAccountQueue.status, 'queued'))
        .all();

      for (const item of queued) {
        const nowIso = new Date().toISOString();
        try {
          const password = decryptSecret(item.encryptedPassword, this.dbContext.masterKey);
          let session = await this.coreBridge.startSignIn(item.email, password);

          // Wait while Go foxrouter-core finishes Fastly PoW/PAT + FxA login
          for (let attempt = 0; attempt < 90 && session.state === 'starting'; attempt++) {
            await new Promise((r) => setTimeout(r, 500));
            const polled = await this.coreBridge.getSignInSession(session.sessionId);
            if (polled) {
              session = polled;
            } else {
              break;
            }
          }

          if (session.state === 'completed' && session.accountId) {
            await this.coreBridge.updateAccountMeta(session.accountId, {
              poolId: item.poolId,
            });
            this.dbContext.db
              .update(bulkAccountQueue)
              .set({
                status: 'completed',
                signInSessionId: session.sessionId,
                challengeType: null,
                errorText: null,
                updatedAt: nowIso,
              })
              .where(eq(bulkAccountQueue.id, item.id))
              .run();
          } else if (session.state === 'failed') {
            this.dbContext.db
              .update(bulkAccountQueue)
              .set({
                status: 'failed',
                signInSessionId: session.sessionId,
                errorText: session.errorMessage ?? 'Sign-in failed',
                updatedAt: nowIso,
              })
              .where(eq(bulkAccountQueue.id, item.id))
              .run();
          } else {
            // Needs OTP / TOTP / CAPTCHA verification from UI
            this.dbContext.db
              .update(bulkAccountQueue)
              .set({
                status: 'needs_challenge',
                challengeType: session.state,
                signInSessionId: session.sessionId,
                updatedAt: nowIso,
              })
              .where(eq(bulkAccountQueue.id, item.id))
              .run();
          }
        } catch (err) {
          this.dbContext.db
            .update(bulkAccountQueue)
            .set({
              status: 'failed',
              errorText: err instanceof Error ? err.message : String(err),
              updatedAt: nowIso,
            })
            .where(eq(bulkAccountQueue.id, item.id))
            .run();
        }
      }
    } finally {
      this.bulkWorkerRunning = false;
    }
  }

  private async executeSwitch(params: {
    poolId: string;
    fromAccount: FirefoxAccount | null;
    toAccount: FirefoxAccount;
    reason: SwitchReason;
    activeQuotaPercent: number;
  }): Promise<SwitchEvent> {
    const { durationMs } = await this.coreBridge.switchPoolAccount(
      params.poolId,
      params.toAccount.id,
    );
    this.sliceBaselines.set(`${params.poolId}:${params.toAccount.id}`, params.toAccount.usedBytes);

    const evt: SwitchEvent = {
      id: `sw-${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      poolId: params.poolId,
      fromAccountId: params.fromAccount?.id ?? null,
      fromEmail: params.fromAccount?.email ?? null,
      toAccountId: params.toAccount.id,
      toEmail: params.toAccount.email,
      reason: params.reason,
      activeQuotaPercent: params.activeQuotaPercent,
      switchDurationMs: durationMs,
    };

    this.dbContext.db
      .insert(switchEvents)
      .values({
        id: evt.id,
        timestamp: evt.timestamp,
        poolId: evt.poolId,
        fromAccountId: evt.fromAccountId,
        fromEmail: evt.fromEmail,
        toAccountId: evt.toAccountId,
        toEmail: evt.toEmail,
        reason: evt.reason,
        activeQuotaPercent: evt.activeQuotaPercent,
        switchDurationMs: evt.switchDurationMs,
      })
      .run();

    this.emit('switch', evt);
    return evt;
  }
}
