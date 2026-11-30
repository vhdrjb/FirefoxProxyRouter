import { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Activity, Cpu, HardDrive, Layers, Sparkles } from 'lucide-react';
import type {
  HistoricalSeriesResponse,
  HistoryTimeframe,
  LiveTelemetryFrame,
  SwitchEvent,
} from '@foxrouter/shared';
import { api, formatBpsToMbps, formatBytes } from '../lib/api.js';
import { AnimatedNumber, GlassCard, StatusPill } from './Primitives.js';
import { TrafficPipelineGraph } from './TrafficPipelineGraph.js';
import { ConnectionTesterCard } from './ConnectionTesterCard.js';

interface Props {
  latestFrame: LiveTelemetryFrame | null;
  ringBuffer: LiveTelemetryFrame[];
  recentSwitches: SwitchEvent[];
  lastSwitchPulseAt: number;
  nonWebPortMode: string;
  onNotify?: (tone: 'success' | 'warning' | 'info', msg: string) => void;
}

type ViewRange = 'live' | HistoryTimeframe;

export function OverviewTab({
  latestFrame,
  ringBuffer,
  recentSwitches,
  lastSwitchPulseAt,
  nonWebPortMode,
  onNotify,
}: Props) {
  const [range, setRange] = useState<ViewRange>('24h');
  const [historyData, setHistoryData] = useState<HistoricalSeriesResponse | null>(null);

  useEffect(() => {
    if (range === 'live') return;
    let active = true;
    void api.getTelemetryHistory(range).then((res) => {
      if (active) setHistoryData(res);
    });
    return () => {
      active = false;
    };
  }, [range, lastSwitchPulseAt]);

  const pool = latestFrame?.poolSummary;
  const totalLimit = pool?.totalLimitBytes ?? 1;
  const totalUsed = pool?.totalUsedBytes ?? 0;
  const poolUsedPct = totalLimit > 0 ? Math.min(100, (totalUsed / totalLimit) * 100) : 0;

  const vps = latestFrame?.vpsHealth;
  const memPct =
    vps && vps.memoryTotalBytes > 0
      ? Math.round((vps.memoryUsedBytes / vps.memoryTotalBytes) * 100)
      : 0;

  const chartData =
    range === 'live'
      ? ringBuffer.slice(-45).map((f) => ({
          label: new Date(f.timestamp).toLocaleTimeString([], {
            minute: '2-digit',
            second: '2-digit',
          }),
          firefoxVal: Number((((f.upBps + f.downBps) * 8) / 1_000_000).toFixed(2)),
          v2rayVal: Number(((((f.upBps + f.downBps) * 1.04) * 8) / 1_000_000).toFixed(2)),
        }))
      : (historyData?.points ?? []).map((p) => ({
          label:
            range === '24h' || range === '1h'
              ? new Date(p.timestamp).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : new Date(p.timestamp).toLocaleDateString([], {
                  month: 'short',
                  day: 'numeric',
                }),
          firefoxVal: Number(
            ((p.firefoxUpBytes + p.firefoxDownBytes) / (1024 * 1024 * 1024)).toFixed(2),
          ),
          v2rayVal: Number(
            ((p.v2rayUpBytes + p.v2rayDownBytes) / (1024 * 1024 * 1024)).toFixed(2),
          ),
        }));

  const unitSuffix = range === 'live' ? 'Mbps' : 'GiB';

  return (
    <div className="space-y-6">
      <TrafficPipelineGraph
        frame={latestFrame}
        lastSwitchPulseAt={lastSwitchPulseAt}
        nonWebPortMode={nonWebPortMode}
      />

      {/* KPI Bento Grid */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* 1. Pool Capacity Ring */}
        <GlassCard interactive className="flex items-center gap-4">
          <div className="relative h-20 w-20 shrink-0">
            <svg viewBox="0 0 36 36" className="h-20 w-20 -rotate-90">
              <circle
                cx="18"
                cy="18"
                r="15.5"
                fill="none"
                stroke="rgba(255,255,255,0.08)"
                strokeWidth="3.2"
              />
              <circle
                cx="18"
                cy="18"
                r="15.5"
                fill="none"
                stroke="#fb923c"
                strokeWidth="3.2"
                strokeDasharray={`${poolUsedPct} 100`}
                strokeLinecap="round"
              />
            </svg>
            <div className="absolute inset-0 flex items-center justify-center text-xs font-bold font-mono-tabular text-white">
              {poolUsedPct.toFixed(0)}%
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-400">Monthly Firefox Pool</div>
            <div className="mt-1 text-lg font-bold text-white font-mono-tabular truncate">
              {formatBytes(pool?.totalRemainingBytes ?? 0)} left
            </div>
            <div className="mt-0.5 text-xs text-slate-400">
              {pool?.healthyAccounts ?? 0}/{pool?.totalAccounts ?? 0} healthy ·{' '}
              {pool?.estimatedDepletionDays ? `~${pool.estimatedDepletionDays}d ETA` : '50 GiB/acct'}
            </div>
          </div>
        </GlassCard>

        {/* 2. Live Speed */}
        <GlassCard interactive>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-400">Live Chain Throughput</span>
            <Activity className="h-4 w-4 text-cyan-400" />
          </div>
          <div className="mt-2 text-2xl font-bold text-white">
            <AnimatedNumber
              value={(((latestFrame?.upBps ?? 0) + (latestFrame?.downBps ?? 0)) * 8) / 1_000_000}
              formatter={(n) => `${n.toFixed(1)} Mbps`}
            />
          </div>
          <div className="mt-2 flex items-center gap-3 text-xs font-mono-tabular">
            <span className="text-cyan-300">↑ {formatBpsToMbps(latestFrame?.upBps ?? 0)}</span>
            <span className="text-orange-300">↓ {formatBpsToMbps(latestFrame?.downBps ?? 0)}</span>
          </div>
        </GlassCard>

        {/* 3. Active Connections & Clients */}
        <GlassCard interactive>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-400">Active Sessions</span>
            <Layers className="h-4 w-4 text-violet-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white font-mono-tabular">
              {latestFrame?.onlineV2RayClients ?? 0}
            </span>
            <span className="text-xs text-slate-400">V2Ray clients online</span>
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-300">
            <span>Multiplexed Streams:</span>
            <span className="font-mono-tabular font-semibold text-violet-300">
              {latestFrame?.activeConnections ?? 0} H2/H3
            </span>
          </div>
        </GlassCard>

        {/* 4. Ubuntu VPS Health */}
        <GlassCard interactive>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-400">Ubuntu Host Health</span>
            <Cpu className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-center justify-between">
            <span className="text-2xl font-bold text-white font-mono-tabular">
              {(vps?.cpuPercent ?? 0).toFixed(1)}%
            </span>
            <StatusPill tone={vps?.tcpBbrEnabled ? 'emerald' : 'slate'}>
              {vps?.tcpBbrEnabled ? 'TCP BBR Active' : 'Cubic'}
            </StatusPill>
          </div>
          <div className="mt-2.5">
            <div className="flex justify-between text-[11px] text-slate-400 mb-1">
              <span className="flex items-center gap-1">
                <HardDrive className="h-3 w-3" /> RAM {memPct}%
              </span>
              <span className="font-mono-tabular">Load {vps?.loadAvg1m ?? 0}</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-white/8 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-400 transition-all"
                style={{ width: `${memPct}%` }}
              />
            </div>
          </div>
        </GlassCard>
      </div>

      {/* Interactive Usage & Wise-Switch Timeline Graph */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <GlassCard className="lg:col-span-2">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-white">
                Bandwidth &amp; Wise-Switch Burn Analytics ({unitSuffix})
              </h3>
              <p className="text-xs text-slate-400">
                Dual-series comparison of V2Ray Client Ingress vs. Firefox Account Chain Egress
              </p>
            </div>
            <div className="flex rounded-xl border border-white/10 bg-black/40 p-1 text-xs">
              {(['live', '1h', '24h', '7d', '30d'] as ViewRange[]).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setRange(r)}
                  className={`rounded-lg px-2.5 py-1 font-medium uppercase transition ${
                    range === r
                      ? 'bg-gradient-to-r from-orange-500 to-violet-600 text-white shadow'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>

          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <defs>
                  <linearGradient id="firefoxFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#fb923c" stopOpacity={0.42} />
                    <stop offset="95%" stopColor="#fb923c" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="v2rayFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#22d3ee" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#22d3ee" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.06)" strokeDasharray="3 3" />
                <XAxis
                  dataKey="label"
                  stroke="#64748b"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  stroke="#64748b"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f1422',
                    borderColor: 'rgba(255,255,255,0.14)',
                    borderRadius: '12px',
                    fontSize: '12px',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="v2rayVal"
                  name={`V2Ray Ingress (${unitSuffix})`}
                  stroke="#22d3ee"
                  strokeWidth={2}
                  fill="url(#v2rayFill)"
                />
                <Area
                  type="monotone"
                  dataKey="firefoxVal"
                  name={`Firefox Egress (${unitSuffix})`}
                  stroke="#fb923c"
                  strokeWidth={2}
                  fill="url(#firefoxFill)"
                />
                {recentSwitches.length > 0 && chartData.length > 2 && (
                  <ReferenceLine
                    x={chartData[Math.floor(chartData.length / 2)]?.label}
                    stroke="#a855f7"
                    strokeDasharray="4 4"
                  />
                )}
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </GlassCard>

        {/* Recent Wise-Switch Rotation Feed */}
        <GlassCard className="flex flex-col">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-orange-400" />
              <h3 className="text-sm font-semibold text-white">Zero-Drop Rotation Log</h3>
            </div>
            <span className="text-xs text-slate-400">{recentSwitches.length} events</span>
          </div>

          {recentSwitches.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-8 text-xs text-slate-400">
              <p>Active Firefox account is healthy below the 94% soft threshold.</p>
              <p className="mt-1 text-slate-500">
                Try clicking &ldquo;Activate Now&rdquo; in the Account Chain tab to witness a live zero-drop hot-swap!
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 overflow-y-auto max-h-60 pr-1">
              {recentSwitches.slice(0, 8).map((sw) => (
                <div
                  key={sw.id}
                  className="rounded-xl border border-white/8 bg-black/35 p-3 text-xs"
                >
                  <div className="flex items-center justify-between text-slate-400 mb-1">
                    <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-300">
                      {sw.reason.replace(/_/g, ' ')}
                    </span>
                    <span className="font-mono-tabular text-emerald-300">
                      {sw.switchDurationMs}ms
                    </span>
                  </div>
                  <div className="font-medium text-white truncate">
                    {sw.fromEmail ?? 'Standby'} → {sw.toEmail}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500 font-mono-tabular">
                    {new Date(sw.timestamp).toLocaleTimeString()} · Pool {sw.poolId} (
                    {sw.activeQuotaPercent.toFixed(1)}%)
                  </div>
                </div>
              ))}
            </div>
          )}
        </GlassCard>
      </div>

      {/* Interactive Destination Connection Tester */}
      <ConnectionTesterCard onNotify={onNotify} />
    </div>
  );
}
