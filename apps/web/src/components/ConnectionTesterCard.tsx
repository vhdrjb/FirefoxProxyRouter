import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Globe,
  Play,
  ShieldBan,
  Sparkles,
  Wifi,
  XCircle,
} from 'lucide-react';
import type {
  ConnectionProbeMode,
  ConnectionProbeResult,
  ProxyPool,
} from '@foxrouter/shared';
import { api, countryFlagEmoji } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';

const QUICK_PRESETS: Array<{ label: string; target: string; hint: string }> = [
  {
    label: 'Exit IP (JSON)',
    target: 'https://api.ipify.org?format=json',
    hint: 'Verify Mozilla Fastly exit IP',
  },
  {
    label: 'Cloudflare Trace',
    target: 'https://www.cloudflare.com/cdn-cgi/trace',
    hint: 'Inspect TLS 1.3 + edge PoP',
  },
  {
    label: 'GitHub HTTPS',
    target: 'https://github.com',
    hint: 'Standard TCP :443 web target',
  },
  {
    label: 'Non-Web Port (:22)',
    target: 'tcp://github.com:22',
    hint: 'Test Non-Web Port Fallback policy',
  },
  {
    label: 'SSRF Guard (127.0.0.1)',
    target: 'http://127.0.0.1:2053',
    hint: 'Verify bogon/loopback protection',
  },
];

export function ConnectionTesterCard({
  onNotify,
  compact = false,
}: {
  onNotify?: (tone: 'success' | 'warning' | 'info', msg: string) => void;
  compact?: boolean;
}) {
  const [target, setTarget] = useState('https://www.cloudflare.com/cdn-cgi/trace');
  const [poolId, setPoolId] = useState('pool-default');
  const [mode, setMode] = useState<ConnectionProbeMode>('auto');
  const [pools, setPools] = useState<ProxyPool[]>([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ConnectionProbeResult | null>(null);
  const [history, setHistory] = useState<ConnectionProbeResult[]>([]);

  useEffect(() => {
    void api
      .getPools()
      .then((res) => {
        setPools(res.pools);
        if (res.pools.length > 0 && !res.pools.some((p) => p.id === poolId)) {
          setPoolId(res.pools[0]!.id);
        }
      })
      .catch(() => {
        // Ignore transient load error
      });

    void api
      .getConnectionTestHistory()
      .then((res) => {
        setHistory(res.history);
        if (res.history.length > 0) {
          setResult((prev) => prev ?? res.history[0]!);
        }
      })
      .catch(() => {
        // Ignore transient load error
      });
  }, []);

  const runProbe = async (overrideTarget?: string) => {
    const address = (overrideTarget ?? target).trim();
    if (!address) {
      onNotify?.('warning', 'Enter a URL, domain, IP, or host:port to test');
      return;
    }
    if (overrideTarget !== undefined) {
      setTarget(overrideTarget);
    }

    setRunning(true);
    try {
      const res = await api.testConnectionAddress({
        target: address,
        poolId,
        mode,
      });
      setResult(res);
      setHistory((prev) => [res, ...prev.filter((item) => item.checkedAt !== res.checkedAt)].slice(0, 8));
      if (res.ok) {
        onNotify?.(
          'success',
          `Connected to ${res.host}:${res.port} in ${res.totalLatencyMs} ms via ${res.outboundTag}`,
        );
      } else {
        onNotify?.(
          'warning',
          res.error ?? `Connection to ${res.host}:${res.port} did not succeed`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection test failed';
      onNotify?.('warning', msg);
    } finally {
      setRunning(false);
    }
  };

  const renderDecisionBadge = (res: ConnectionProbeResult) => {
    switch (res.routingDecision) {
      case 'firefox_chain':
        return <StatusPill tone="emerald">Firefox Chain ({res.outboundTag})</StatusPill>;
      case 'blocked_ssrf':
        return <StatusPill tone="rose">SSRF Blocked (Blackhole)</StatusPill>;
      case 'blocked_non_web_port':
        return <StatusPill tone="amber">Refused Non-Web Port</StatusPill>;
      case 'fallback_direct_vps':
        return <StatusPill tone="cyan">Direct VPS Fallback</StatusPill>;
      case 'fallback_warp':
        return <StatusPill tone="violet">WARP Fallback</StatusPill>;
      case 'fallback_custom_socks':
        return <StatusPill tone="violet">Custom SOCKS5 Fallback</StatusPill>;
    }
  };

  return (
    <GlassCard className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-500/25 via-orange-500/20 to-violet-500/25 border border-cyan-400/30">
            <Wifi className="h-4 w-4 text-cyan-300" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-white">
                Live Destination Connection Tester
              </h3>
              <StatusPill tone="cyan">Try Address</StatusPill>
            </div>
            <p className="text-xs text-slate-400">
              Test any URL, domain, IP, or <code className="text-slate-300">host:port</code> through
              your Firefox SOCKS5 pool &amp; Xray routing rules
            </p>
          </div>
        </div>

        {result && (
          <div className="flex items-center gap-2 text-xs font-mono-tabular">
            <StatusPill tone={result.ok ? 'emerald' : 'rose'} pulse={running}>
              {result.ok
                ? `REACHABLE · ${result.totalLatencyMs} ms`
                : `${result.routingDecision.startsWith('blocked') ? 'BLOCKED' : 'FAILED'} · ${result.totalLatencyMs} ms`}
            </StatusPill>
          </div>
        )}
      </div>

      {/* Input Bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runProbe();
        }}
        className="grid grid-cols-1 gap-2.5 lg:grid-cols-12"
      >
        <div className="lg:col-span-6 relative">
          <Globe className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="Enter URL, domain, IP, or host:port (e.g. https://ifconfig.me/ip or 1.1.1.1:443)"
            aria-label="Target address to test connection"
            className="w-full rounded-xl border border-white/14 bg-black/50 pl-10 pr-3.5 py-2.5 text-xs font-mono-tabular text-white placeholder:text-slate-500 focus:border-cyan-400/60 focus:outline-none"
          />
        </div>

        <div className="lg:col-span-2">
          <select
            value={poolId}
            onChange={(e) => setPoolId(e.target.value)}
            aria-label="Proxy pool selector"
            className="w-full rounded-xl border border-white/14 bg-black/60 px-3 py-2.5 text-xs text-white focus:border-cyan-400/60 focus:outline-none"
          >
            {pools.length > 0 ? (
              pools.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (:{p.listenPort})
                </option>
              ))
            ) : (
              <option value="pool-default">Primary Pool (:10810)</option>
            )}
          </select>
        </div>

        <div className="lg:col-span-2">
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as ConnectionProbeMode)}
            aria-label="Probe protocol mode"
            className="w-full rounded-xl border border-white/14 bg-black/60 px-3 py-2.5 text-xs text-white focus:border-cyan-400/60 focus:outline-none"
          >
            <option value="auto">Auto (HTTP/S or TCP)</option>
            <option value="http">HTTP / HTTPS GET</option>
            <option value="tcp">Raw TCP Handshake</option>
          </select>
        </div>

        <div className="lg:col-span-2">
          <button
            type="submit"
            disabled={running}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-orange-500 via-rose-500 to-violet-600 px-4 py-2.5 text-xs font-semibold text-white shadow-md shadow-orange-500/20 hover:brightness-110 disabled:opacity-60 transition"
          >
            {running ? (
              <>
                <Activity className="h-3.5 w-3.5 animate-spin" />
                Probing...
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 fill-current" />
                Test Connection
              </>
            )}
          </button>
        </div>
      </form>

      {/* Quick Target Presets */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="text-slate-400 mr-1 inline-flex items-center gap-1">
          <Sparkles className="h-3 w-3 text-orange-400" /> Quick targets:
        </span>
        {QUICK_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            disabled={running}
            title={preset.hint}
            onClick={() => void runProbe(preset.target)}
            className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-slate-300 hover:border-cyan-400/40 hover:bg-cyan-500/10 hover:text-white transition"
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Diagnostic Result Breakdown */}
      <AnimatePresence mode="wait">
        {result && (
          <motion.div
            key={result.checkedAt}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16 }}
            className="space-y-3 rounded-xl border border-white/10 bg-black/45 p-4"
          >
            {/* Top Summary Strip */}
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/8">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {result.ok ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                ) : result.routingDecision.startsWith('blocked') ? (
                  <ShieldBan className="h-4 w-4 text-rose-400 shrink-0" />
                ) : (
                  <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
                )}
                <span className="font-mono-tabular font-semibold text-white">
                  {result.normalizedTarget}
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-slate-500" />
                {renderDecisionBadge(result)}
                {result.statusCode !== null && (
                  <StatusPill tone={result.statusCode < 400 ? 'emerald' : 'amber'}>
                    HTTP {result.statusCode} {result.statusText ?? ''}
                  </StatusPill>
                )}
                {result.tlsVersion && (
                  <StatusPill tone="violet">{result.tlsVersion}</StatusPill>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs font-mono-tabular text-slate-300">
                {result.exitIp && (
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1">
                    <span>{countryFlagEmoji(result.exitCountry)}</span>
                    <span>{result.exitCity || result.exitCountry || 'Relay'}</span>
                    <span className="text-slate-500">·</span>
                    <span className="text-cyan-300">{result.exitIp}</span>
                  </span>
                )}
                <span className="inline-flex items-center gap-1 text-slate-400">
                  <Clock className="h-3.5 w-3.5 text-orange-300" />
                  <strong className="text-white">{result.totalLatencyMs} ms</strong> total
                </span>
              </div>
            </div>

            {/* Error Banner (if failed / blocked) */}
            {result.error && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{result.error}</span>
              </div>
            )}

            {/* Hop-by-Hop Steps */}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              {result.steps.map((st, idx) => {
                const badgeColor =
                  st.status === 'ok'
                    ? 'border-emerald-400/25 bg-emerald-500/8 text-emerald-300'
                    : st.status === 'warn'
                      ? 'border-amber-400/25 bg-amber-500/8 text-amber-300'
                      : 'border-rose-400/25 bg-rose-500/8 text-rose-300';
                return (
                  <div
                    key={`${st.step}-${idx}`}
                    className={`rounded-lg border p-2.5 text-xs ${badgeColor}`}
                  >
                    <div className="flex items-center justify-between gap-2 font-semibold text-white">
                      <span className="truncate">
                        {idx + 1}. {st.step}
                      </span>
                      {st.latencyMs !== null && (
                        <span className="font-mono-tabular text-[11px] opacity-90 shrink-0">
                          {st.latencyMs} ms
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-300 leading-relaxed">
                      {st.detail}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Optional HTTP Body Snippet */}
            {result.responseSnippet && (
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                  <span>Response Payload Preview ({result.contentType ?? 'text/plain'})</span>
                  {result.activeAccountEmail && (
                    <span>Account: {result.activeAccountEmail}</span>
                  )}
                </div>
                <pre className="max-h-28 overflow-auto rounded-lg border border-white/10 bg-[#05070c] p-2.5 font-mono-tabular text-[11px] text-cyan-200 whitespace-pre-wrap break-all">
                  {result.responseSnippet}
                </pre>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Recent Probe History Pills */}
      {!compact && history.length > 1 && (
        <div className="pt-1 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-slate-500">Recent checks:</span>
          {history.slice(0, 5).map((item, idx) => (
            <button
              key={`${item.checkedAt}-${idx}`}
              type="button"
              onClick={() => setResult(item)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono-tabular transition ${
                result?.checkedAt === item.checkedAt
                  ? 'border-cyan-400/40 bg-cyan-500/12 text-white'
                  : 'border-white/8 bg-white/4 text-slate-400 hover:text-white'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  item.ok ? 'bg-emerald-400' : 'bg-rose-400'
                }`}
              />
              <span className="max-w-[180px] truncate">
                {item.host}:{item.port}
              </span>
              <span className="text-slate-500">{item.totalLatencyMs}ms</span>
            </button>
          ))}
        </div>
      )}
    </GlassCard>
  );
}
