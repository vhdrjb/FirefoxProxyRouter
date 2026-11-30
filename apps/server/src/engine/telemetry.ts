import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { and, asc, eq, gte, lt } from 'drizzle-orm';
import {
  HistoricalSeriesResponse,
  HistoricalUsagePoint,
  HistoryTimeframe,
  LiveTelemetryFrame,
  PoolCapacitySummary,
  SwitchEvent,
  SwitchReason,
  VpsSystemHealth,
} from '@foxrouter/shared';
import type { FirefoxCoreBridge } from '../bridges/firefox-core.bridge.js';
import type { ThreeXUiBridge } from '../bridges/threexui.bridge.js';
import type { DatabaseContext } from '../db/index.js';
import {
  cloudflareSettings,
  switchEvents,
  trafficRollups5m,
  trafficRollupsHourly,
} from '../db/schema.js';
import type { WiseSwitcherSupervisor } from './wise-switcher.js';

const MAX_RING_POINTS = 180; // 6 minutes @ 2s resolution

function floorTo5MinuteIso(date: Date): string {
  const ms = date.getTime();
  const bucket = Math.floor(ms / (5 * 60 * 1000)) * (5 * 60 * 1000);
  return new Date(bucket).toISOString();
}

function floorToHourIso(date: Date): string {
  const ms = date.getTime();
  const bucket = Math.floor(ms / (60 * 60 * 1000)) * (60 * 60 * 1000);
  return new Date(bucket).toISOString();
}

export class TelemetryCollector extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private readonly ringBuffer: LiveTelemetryFrame[] = [];

  private prevCoreUpTotal = 0;
  private prevCoreDownTotal = 0;
  private prevV2RayUpTotal = 0;
  private prevV2RayDownTotal = 0;
  private hasBaseline = false;

  private prevCpuIdle = 0;
  private prevCpuTotal = 0;

  constructor(
    private readonly dbContext: DatabaseContext,
    private readonly coreBridge: FirefoxCoreBridge,
    private readonly threeXUiBridge: ThreeXUiBridge,
    private readonly wiseSwitcher: WiseSwitcherSupervisor,
  ) {
    super();
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    void this.sampleOnce().catch(() => {});
    this.timer = setInterval(() => {
      void this.sampleOnce().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getRecentFrames(): LiveTelemetryFrame[] {
    return [...this.ringBuffer];
  }

  async getLatestFrame(): Promise<LiveTelemetryFrame> {
    if (this.ringBuffer.length > 0) {
      return this.ringBuffer[this.ringBuffer.length - 1]!;
    }
    return this.sampleOnce();
  }

  /**
   * Samples live Firefox Core pools, 3x-ui inbounds, Wise-Switch account pool capacity,
   * and Ubuntu host metrics; updates 5m & 1h SQLite rollups; broadcasts SSE frame.
   */
  async sampleOnce(now = new Date()): Promise<LiveTelemetryFrame> {
    const [coreStatus, accounts, inbounds, onlineEmails] = await Promise.all([
      this.coreBridge.getStatus(),
      this.wiseSwitcher.getMergedAccounts(),
      this.threeXUiBridge.listInbounds(),
      this.threeXUiBridge.getOnlineClients(),
    ]);

    let coreUpTotal = 0;
    let coreDownTotal = 0;
    for (const p of coreStatus.pools) {
      coreUpTotal += p.upBytes;
      coreDownTotal += p.downBytes;
    }

    let v2rayUpTotal = 0;
    let v2rayDownTotal = 0;
    for (const inb of inbounds) {
      v2rayUpTotal += inb.upBytes;
      v2rayDownTotal += inb.downBytes;
      for (const c of inb.clients) {
        v2rayUpTotal += c.upBytes;
        v2rayDownTotal += c.downBytes;
      }
    }

    let deltaCoreUp = 0;
    let deltaCoreDown = 0;
    let deltaV2RayUp = 0;
    let deltaV2RayDown = 0;

    if (this.hasBaseline) {
      deltaCoreUp = Math.max(0, coreUpTotal - this.prevCoreUpTotal);
      deltaCoreDown = Math.max(0, coreDownTotal - this.prevCoreDownTotal);
      deltaV2RayUp = Math.max(0, v2rayUpTotal - this.prevV2RayUpTotal);
      deltaV2RayDown = Math.max(0, v2rayDownTotal - this.prevV2RayDownTotal);
    }
    this.prevCoreUpTotal = coreUpTotal;
    this.prevCoreDownTotal = coreDownTotal;
    this.prevV2RayUpTotal = v2rayUpTotal;
    this.prevV2RayDownTotal = v2rayDownTotal;
    this.hasBaseline = true;

    if (
      deltaCoreUp > 0 ||
      deltaCoreDown > 0 ||
      deltaV2RayUp > 0 ||
      deltaV2RayDown > 0 ||
      coreStatus.activeStreams > 0
    ) {
      this.recordRollupDelta({
        now,
        firefoxUpDelta: deltaCoreUp,
        firefoxDownDelta: deltaCoreDown,
        v2rayUpDelta: deltaV2RayUp,
        v2rayDownDelta: deltaV2RayDown,
        activeStreams: coreStatus.activeStreams,
      });
    }

    const defaultPool =
      coreStatus.pools.find((p) => p.isDefault) ?? coreStatus.pools[0] ?? null;
    const activeAccount =
      accounts.find((a) => a.id === defaultPool?.activeAccountId) ??
      accounts.find((a) => a.status === 'active') ??
      null;

    const activeQuotaPercent =
      activeAccount && !activeAccount.unlimited && activeAccount.limitBytes > 0
        ? Math.min(
            100,
            Math.round((activeAccount.usedBytes / activeAccount.limitBytes) * 10000) / 100,
          )
        : 0;

    const cfRow = this.dbContext.db
      .select()
      .from(cloudflareSettings)
      .where(eq(cloudflareSettings.id, 1))
      .get();

    const poolSummary = this.computePoolCapacitySummary(accounts, now);
    const vpsHealth = this.readVpsHealth();

    const frame: LiveTelemetryFrame = {
      timestamp: now.toISOString(),
      upBps: coreStatus.upBps,
      downBps: coreStatus.downBps,
      activeConnections: coreStatus.activeStreams,
      onlineV2RayClients: onlineEmails.length,
      activeAccountId: activeAccount?.id ?? null,
      activeAccountEmail: activeAccount?.email ?? null,
      activeAccountQuotaPercent: activeQuotaPercent,
      exitIp: activeAccount?.exitIp ?? null,
      exitCountryCode: activeAccount?.exitCountry ?? defaultPool?.selectedCountry ?? null,
      exitCity: activeAccount?.exitCity ?? null,
      exitLatencyMs: activeAccount?.lastLatencyMs ?? null,
      cloudflareStealthActive: Boolean(cfRow && cfRow.mode !== 'off'),
      poolSummary,
      vpsHealth,
    };

    this.ringBuffer.push(frame);
    if (this.ringBuffer.length > MAX_RING_POINTS) {
      this.ringBuffer.shift();
    }

    this.emit('frame', frame);
    return frame;
  }

  /**
   * Explicitly records traffic rollup increments into 5-minute and 1-hour SQLite buckets
   * and enforces retention policies (14 days for 5m, 365 days for hourly).
   */
  recordRollupDelta(params: {
    now: Date;
    firefoxUpDelta: number;
    firefoxDownDelta: number;
    v2rayUpDelta: number;
    v2rayDownDelta: number;
    activeStreams: number;
  }): void {
    const bucket5m = floorTo5MinuteIso(params.now);
    const bucket1h = floorToHourIso(params.now);

    const existing5m = this.dbContext.db
      .select()
      .from(trafficRollups5m)
      .where(eq(trafficRollups5m.timestampBucket, bucket5m))
      .get();

    if (!existing5m) {
      this.dbContext.db
        .insert(trafficRollups5m)
        .values({
          timestampBucket: bucket5m,
          firefoxUpBytes: params.firefoxUpDelta,
          firefoxDownBytes: params.firefoxDownDelta,
          v2rayUpBytes: params.v2rayUpDelta,
          v2rayDownBytes: params.v2rayDownDelta,
          activeConnectionsPeak: params.activeStreams,
        })
        .run();
    } else {
      this.dbContext.db
        .update(trafficRollups5m)
        .set({
          firefoxUpBytes: existing5m.firefoxUpBytes + params.firefoxUpDelta,
          firefoxDownBytes: existing5m.firefoxDownBytes + params.firefoxDownDelta,
          v2rayUpBytes: existing5m.v2rayUpBytes + params.v2rayUpDelta,
          v2rayDownBytes: existing5m.v2rayDownBytes + params.v2rayDownDelta,
          activeConnectionsPeak: Math.max(
            existing5m.activeConnectionsPeak,
            params.activeStreams,
          ),
        })
        .where(eq(trafficRollups5m.timestampBucket, bucket5m))
        .run();
    }

    const existing1h = this.dbContext.db
      .select()
      .from(trafficRollupsHourly)
      .where(eq(trafficRollupsHourly.timestampBucket, bucket1h))
      .get();

    if (!existing1h) {
      this.dbContext.db
        .insert(trafficRollupsHourly)
        .values({
          timestampBucket: bucket1h,
          firefoxUpBytes: params.firefoxUpDelta,
          firefoxDownBytes: params.firefoxDownDelta,
          v2rayUpBytes: params.v2rayUpDelta,
          v2rayDownBytes: params.v2rayDownDelta,
          activeConnectionsPeak: params.activeStreams,
        })
        .run();
    } else {
      this.dbContext.db
        .update(trafficRollupsHourly)
        .set({
          firefoxUpBytes: existing1h.firefoxUpBytes + params.firefoxUpDelta,
          firefoxDownBytes: existing1h.firefoxDownBytes + params.firefoxDownDelta,
          v2rayUpBytes: existing1h.v2rayUpBytes + params.v2rayUpDelta,
          v2rayDownBytes: existing1h.v2rayDownBytes + params.v2rayDownDelta,
          activeConnectionsPeak: Math.max(
            existing1h.activeConnectionsPeak,
            params.activeStreams,
          ),
        })
        .where(eq(trafficRollupsHourly.timestampBucket, bucket1h))
        .run();
    }

    // Prune expired buckets
    const cutoff5m = new Date(params.now.getTime() - 14 * 24 * 3600 * 1000).toISOString();
    const cutoff1h = new Date(params.now.getTime() - 365 * 24 * 3600 * 1000).toISOString();
    this.dbContext.db
      .delete(trafficRollups5m)
      .where(lt(trafficRollups5m.timestampBucket, cutoff5m))
      .run();
    this.dbContext.db
      .delete(trafficRollupsHourly)
      .where(lt(trafficRollupsHourly.timestampBucket, cutoff1h))
      .run();
  }

  getHistory(timeframe: HistoryTimeframe, now = new Date()): HistoricalSeriesResponse {
    const windowMsMap: Record<HistoryTimeframe, number> = {
      '1h': 60 * 60 * 1000,
      '24h': 24 * 60 * 60 * 1000,
      '7d': 7 * 24 * 60 * 60 * 1000,
      '30d': 30 * 24 * 60 * 60 * 1000,
    };
    const sinceIso = new Date(now.getTime() - windowMsMap[timeframe]).toISOString();

    let points: HistoricalUsagePoint[] = [];
    if (timeframe === '1h' || timeframe === '24h') {
      const rows = this.dbContext.db
        .select()
        .from(trafficRollups5m)
        .where(gte(trafficRollups5m.timestampBucket, sinceIso))
        .orderBy(asc(trafficRollups5m.timestampBucket))
        .all();

      points = rows.map((r) => ({
        timestamp: r.timestampBucket,
        firefoxUpBytes: r.firefoxUpBytes,
        firefoxDownBytes: r.firefoxDownBytes,
        v2rayUpBytes: r.v2rayUpBytes,
        v2rayDownBytes: r.v2rayDownBytes,
        activeConnectionsPeak: r.activeConnectionsPeak,
      }));
    } else {
      const rows = this.dbContext.db
        .select()
        .from(trafficRollupsHourly)
        .where(gte(trafficRollupsHourly.timestampBucket, sinceIso))
        .orderBy(asc(trafficRollupsHourly.timestampBucket))
        .all();

      points = rows.map((r) => ({
        timestamp: r.timestampBucket,
        firefoxUpBytes: r.firefoxUpBytes,
        firefoxDownBytes: r.firefoxDownBytes,
        v2rayUpBytes: r.v2rayUpBytes,
        v2rayDownBytes: r.v2rayDownBytes,
        activeConnectionsPeak: r.activeConnectionsPeak,
      }));
    }

    const evtRows = this.dbContext.db
      .select()
      .from(switchEvents)
      .where(and(gte(switchEvents.timestamp, sinceIso)))
      .orderBy(asc(switchEvents.timestamp))
      .all();

    const mappedEvents: SwitchEvent[] = evtRows.map((r) => ({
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

    return {
      timeframe,
      points,
      switchEvents: mappedEvents,
    };
  }

  private computePoolCapacitySummary(
    accounts: Awaited<ReturnType<WiseSwitcherSupervisor['getMergedAccounts']>>,
    now: Date,
  ): PoolCapacitySummary {
    let healthyAccounts = 0;
    let totalLimitBytes = 0;
    let totalUsedBytes = 0;

    for (const acc of accounts) {
      if (!acc.enabled || acc.status === 'disabled') continue;
      if (acc.status === 'active' || acc.status === 'ready') {
        healthyAccounts++;
      }
      totalLimitBytes += acc.limitBytes;
      totalUsedBytes += Math.min(acc.limitBytes, acc.usedBytes);
    }

    const totalRemainingBytes = Math.max(0, totalLimitBytes - totalUsedBytes);

    // Trailing 24h burn rate from 5-minute rollups
    const since24hIso = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const rows24h = this.dbContext.db
      .select()
      .from(trafficRollups5m)
      .where(gte(trafficRollups5m.timestampBucket, since24hIso))
      .all();

    let trailing24hBytes = 0;
    for (const r of rows24h) {
      trailing24hBytes += r.firefoxUpBytes + r.firefoxDownBytes;
    }

    const burnRateBytesPerDay = trailing24hBytes;
    const estimatedDepletionDays =
      burnRateBytesPerDay > 0
        ? Math.round((totalRemainingBytes / burnRateBytesPerDay) * 10) / 10
        : null;

    return {
      totalAccounts: accounts.length,
      healthyAccounts,
      totalLimitBytes,
      totalUsedBytes,
      totalRemainingBytes,
      burnRateBytesPerDay,
      estimatedDepletionDays,
    };
  }

  private readVpsHealth(): VpsSystemHealth {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const load1m = os.loadavg()[0] ?? 0;

    let cpuPercent = 0;
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      for (const type of Object.keys(cpu.times) as Array<keyof typeof cpu.times>) {
        total += cpu.times[type];
      }
      idle += cpu.times.idle;
    }
    if (this.prevCpuTotal > 0 && total > this.prevCpuTotal) {
      const idleDelta = idle - this.prevCpuIdle;
      const totalDelta = total - this.prevCpuTotal;
      cpuPercent = Math.min(
        100,
        Math.max(0, Math.round((1 - idleDelta / totalDelta) * 1000) / 10),
      );
    }
    this.prevCpuIdle = idle;
    this.prevCpuTotal = total;

    let tcpBbrEnabled = false;
    try {
      const cc = fs.readFileSync('/proc/sys/net/ipv4/tcp_congestion_control', 'utf8').trim();
      tcpBbrEnabled = cc.includes('bbr');
    } catch {
      tcpBbrEnabled = false;
    }

    let osRelease = `${os.type()} ${os.release()}`;
    try {
      const rawRelease = fs.readFileSync('/etc/os-release', 'utf8');
      const prettyMatch = rawRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      if (prettyMatch?.[1]) {
        osRelease = prettyMatch[1];
      }
    } catch {
      // Keep os.type() fallback
    }

    return {
      cpuPercent,
      memoryUsedBytes: usedMem,
      memoryTotalBytes: totalMem,
      uptimeSeconds: Math.floor(os.uptime()),
      loadAvg1m: Math.round(load1m * 100) / 100,
      tcpBbrEnabled,
      osRelease,
    };
  }
}
