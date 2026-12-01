import { useEffect, useState } from 'react';
import {
  Globe,
  Radar,
  ShieldAlert,
  Terminal,
  Pause,
  Play,
  CheckCircle2,
} from 'lucide-react';
import type { FastlyLocation, NetworkBypassConfig } from '@foxrouter/shared';
import { api, countryFlagEmoji, type LogEntry } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';
import { ConnectionTesterCard } from './ConnectionTesterCard.js';

export function LocationsAndLogsTab({
  mode,
  onNotify,
}: {
  mode: 'locations' | 'logs';
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
}) {
  const [locations, setLocations] = useState<FastlyLocation[]>([]);
  const [pinging, setPinging] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const [bypass, setBypass] = useState<NetworkBypassConfig | null>(null);
  const [relaySteps, setRelaySteps] = useState<
    Array<{ step: string; status: string; detail: string }>
  >([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logServiceFilter, setLogServiceFilter] = useState('all');
  const [pausedLogs, setPausedLogs] = useState(false);

  useEffect(() => {
    if (mode === 'locations') {
      void api.getPools().then((r) => setLocations(r.locations));
    } else {
      void api.getNetworkBypass().then((r) => setBypass(r.config));
      void api.getRecentLogs().then((r) => setLogs(r.entries));
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== 'logs' || pausedLogs) return;
    const t = setInterval(() => {
      void api.getRecentLogs().then((r) => setLogs(r.entries));
    }, 3000);
    return () => clearInterval(t);
  }, [mode, pausedLogs]);

  if (mode === 'locations') {
    const filtered = locations.filter(
      (l) =>
        l.countryName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        l.countryCode.toLowerCase().includes(searchQuery.toLowerCase()) ||
        l.cityName.toLowerCase().includes(searchQuery.toLowerCase()),
    );

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-white">
              Mozilla Fastly Exit Locations ({locations.length} Regions)
            </h2>
            <p className="text-xs text-slate-400">
              Measure real-time uTLS HTTP/2 handshake latency to Mozilla Fastly edge relays
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search country or city..."
              className="rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-xs text-white"
            />
            <button
              type="button"
              disabled={pinging}
              onClick={async () => {
                setPinging(true);
                const res = await api.pingLocations();
                setLocations(res.locations);
                setPinging(false);
                onNotify('info', 'Sorted Mozilla Fastly exits by lowest latency');
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-500 to-violet-600 px-4 py-2 text-xs font-semibold text-white"
            >
              <Radar className={`h-4 w-4 ${pinging ? 'animate-spin' : ''}`} />
              {pinging ? 'Sweeping Relays...' : 'Ping All Locations'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((loc) => {
            const ms = loc.latencyMs ?? 45;
            const barWidth = Math.max(8, Math.min(100, 100 - ms / 2.2));
            return (
              <GlassCard key={loc.countryCode} interactive>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2.5">
                    <span className="text-2xl">{countryFlagEmoji(loc.countryCode)}</span>
                    <div>
                      <div className="text-sm font-semibold text-white">{loc.countryName}</div>
                      <div className="text-xs text-slate-400">
                        {loc.cityName || 'Anycast'} · {loc.serverCount} relays
                      </div>
                    </div>
                  </div>
                  {loc.recommended && <StatusPill tone="emerald">Recommended</StatusPill>}
                </div>

                <div className="mt-3">
                  <div className="flex justify-between text-xs font-mono-tabular mb-1">
                    <span className="text-slate-400">Edge Handshake</span>
                    <span className={ms < 35 ? 'text-emerald-300 font-bold' : 'text-cyan-300'}>
                      {ms} ms
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-white/8 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-400 transition-all duration-500"
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>
                </div>
              </GlassCard>
            );
          })}
        </div>
      </div>
    );
  }

  // Logs & Censorship Bypass View
  const visibleLogs = logs.filter(
    (l) => logServiceFilter === 'all' || l.service === logServiceFilter,
  );

  return (
    <div className="space-y-6">
      <ConnectionTesterCard onNotify={onNotify} />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
      {/* Live Streaming Terminal Viewer */}
      <GlassCard className="xl:col-span-2 flex flex-col">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-white">
              Unified Control-Plane &amp; Core Telemetry Logs
            </h3>
          </div>
          <div className="flex items-center gap-2 text-xs">
            {['all', 'foxrouter-core', '3x-ui/xray', 'cloudflared', 'wise-switcher'].map((svc) => (
              <button
                key={svc}
                type="button"
                onClick={() => setLogServiceFilter(svc)}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  logServiceFilter === svc
                    ? 'bg-orange-500/20 border border-orange-400/40 text-orange-200'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {svc}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setPausedLogs(!pausedLogs)}
              className="inline-flex items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2.5 py-1 text-slate-200"
            >
              {pausedLogs ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
              {pausedLogs ? 'Resume' : 'Pause'}
            </button>
          </div>
        </div>

        <div className="flex-1 rounded-xl border border-white/10 bg-[#05070c] p-4 font-mono-tabular text-xs space-y-2 max-h-[440px] overflow-y-auto">
          {visibleLogs.map((entry) => (
            <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
              <span className="text-slate-500 shrink-0">
                {new Date(entry.timestamp).toLocaleTimeString()}
              </span>
              <span
                className={`shrink-0 rounded px-1.5 py-0.2 text-[10px] font-bold ${
                  entry.level === 'WARN'
                    ? 'bg-amber-500/20 text-amber-300'
                    : entry.level === 'DEBUG'
                      ? 'bg-slate-500/20 text-slate-300'
                      : 'bg-emerald-500/20 text-emerald-300'
                }`}
              >
                {entry.level}
              </span>
              <span className="text-cyan-300 shrink-0">[{entry.service}]</span>
              <span className="text-slate-200 break-words">{entry.message}</span>
            </div>
          ))}
        </div>
      </GlassCard>

      {/* Censorship Bypass (uTLS / HelloSplit / ECH / DoH) */}
      {bypass && (
        <GlassCard className="space-y-4 text-xs">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-violet-400" />
            <h3 className="text-sm font-semibold text-white">
              uTLS ECH &amp; ClientHello Fragmentation
            </h3>
          </div>

          <div>
            <label className="block text-slate-300 mb-1">TLS ClientHello Split Mode</label>
            <select
              value={bypass.helloSplit}
              onChange={(e) =>
                setBypass({
                  ...bypass,
                  helloSplit: e.target.value as NetworkBypassConfig['helloSplit'],
                })
              }
              className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
            >
              <option value="auto">Auto (Adaptive DPI Fragmentation)</option>
              <option value="sni">Split at SNI Extension Offset</option>
              <option value="first-byte">First-Byte Split</option>
              <option value="record">Multi-Record TLS Split</option>
              <option value="off">Off</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-300 mb-1">Encrypted Client Hello (ECH)</label>
            <select
              value={bypass.apiRelayEch}
              onChange={(e) =>
                setBypass({
                  ...bypass,
                  apiRelayEch: e.target.value as NetworkBypassConfig['apiRelayEch'],
                })
              }
              className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
            >
              <option value="on">Opportunistic ECH via DoH</option>
              <option value="require">Strict Require ECH</option>
              <option value="off">Disabled</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-300 mb-1">Optional FxA/Guardian API Relay URL</label>
            <input
              type="text"
              value={bypass.apiRelayUrl}
              onChange={(e) => setBypass({ ...bypass, apiRelayUrl: e.target.value })}
              placeholder="https://guardian-relay.workers.dev"
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
            />
          </div>

          <div>
            <label className="block text-slate-300 mb-1">Optional Upstream SOCKS5 Proxy (FxA Sign-In / Restricted Datacenter IP)</label>
            <input
              type="text"
              value={bypass.upstreamSocks5 ?? ''}
              onChange={(e) => setBypass({ ...bypass, upstreamSocks5: e.target.value })}
              placeholder="socks5://user:pass@127.0.0.1:40000"
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              Routes Mozilla FxA authentication &amp; Fastly challenges through an upstream SOCKS5 (e.g. WARP / residential proxy) if your VPS datacenter IP is rate-limited.
            </p>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={async () => {
                await api.saveNetworkBypass(bypass);
                onNotify('success', 'Applied uTLS & DoH bypass parameters to foxrouter-core');
              }}
              className="flex-1 rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2 font-semibold text-white"
            >
              Save Bypass
            </button>
            <button
              type="button"
              onClick={async () => {
                const res = await api.testRelay(bypass.apiRelayUrl);
                setRelaySteps(res.steps);
              }}
              className="rounded-xl border border-cyan-400/30 bg-cyan-500/12 px-3 py-2 font-medium text-cyan-200"
            >
              <Globe className="h-4 w-4 inline mr-1" />
              Test ECH
            </button>
          </div>

          {relaySteps.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-white/10 bg-black/40 p-3">
              {relaySteps.map((st) => (
                <div key={st.step} className="flex items-start gap-2 text-[11px]">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold text-white">{st.step}:</span>{' '}
                    <span className="text-slate-400">{st.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </GlassCard>
      )}
      </div>
    </div>
  );
}
