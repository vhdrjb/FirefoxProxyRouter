import { useState } from 'react';
import { motion } from 'framer-motion';
import {
  Users,
  CloudLightning,
  Cpu,
  Flame,
  Globe,
  RefreshCw,
} from 'lucide-react';
import type { LiveTelemetryFrame } from '@foxrouter/shared';
import { countryFlagEmoji, formatBpsToMbps } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';

interface Props {
  frame: LiveTelemetryFrame | null;
  lastSwitchPulseAt: number;
  nonWebPortMode: string;
}

export function TrafficPipelineGraph({ frame, lastSwitchPulseAt, nonWebPortMode }: Props) {
  const [selectedStage, setSelectedStage] = useState<number | null>(null);

  const totalBps = (frame?.upBps ?? 0) + (frame?.downBps ?? 0);
  const mbps = (totalBps * 8) / 1_000_000;
  // Scale particle animation speed between 1.1s (fast traffic) and 4.2s (idle)
  const animDurationSec = Math.max(1.1, Math.min(4.2, 4.0 - Math.min(2.8, mbps / 35)));
  const isSwitchShockwave = Date.now() - lastSwitchPulseAt < 5000;

  const stages = [
    {
      title: 'V2Ray Clients',
      sub: `${frame?.onlineV2RayClients ?? 0} online · ${frame?.activeConnections ?? 0} streams`,
      badge: 'VLESS / VMess / HY2 / WG',
      icon: Users,
      accent: 'from-cyan-500/20 to-blue-600/20 border-cyan-400/30 text-cyan-300',
      detail:
        'Supports every 3x-ui protocol simultaneously with zero client config changes after x-ui.db import.',
    },
    {
      title: frame?.cloudflareStealthActive ? 'Cloudflare Tunnel' : 'Edge Ingress',
      sub: frame?.cloudflareStealthActive ? 'Zero Open VPS Ports' : 'Direct Socket Mode',
      badge: frame?.cloudflareStealthActive ? 'AS13335 Cloaked' : 'Direct Port',
      icon: CloudLightning,
      accent: frame?.cloudflareStealthActive
        ? 'from-amber-500/22 to-orange-600/20 border-amber-400/35 text-amber-300'
        : 'from-slate-500/20 to-slate-700/20 border-white/15 text-slate-300',
      detail: frame?.cloudflareStealthActive
        ? 'Outbound QUIC/H2 cloudflared tunnel hides your Ubuntu VPS IP behind Cloudflare Anycast.'
        : 'Enable Cloudflare Tunnel in the Cloudflare Shield tab to hide your VPS public IP.',
    },
    {
      title: '3x-ui Xray Core',
      sub: 'TCP 80,443,8080,8443 + UDP',
      badge: `Non-Web: ${nonWebPortMode}`,
      icon: Cpu,
      accent: 'from-violet-500/22 to-purple-600/20 border-violet-400/30 text-violet-300',
      detail:
        'Blocks private/loopback SSRF ranges first, routes Mozilla web/QUIC ports to 127.0.0.1:10810, and applies your Non-Web Port policy.',
    },
    {
      title: 'Wise Switcher',
      sub: '127.0.0.1:10810 (TUN-Free)',
      badge: `${(frame?.activeAccountQuotaPercent ?? 0).toFixed(1)}% of 50 GiB`,
      icon: RefreshCw,
      accent: isSwitchShockwave
        ? 'from-emerald-400/35 to-cyan-500/30 border-emerald-300/60 text-emerald-200'
        : 'from-orange-500/25 to-rose-600/20 border-orange-400/35 text-orange-300',
      detail:
        'Zero-drop HTTP/2 & HTTP/3 UpdateToken hot-swap rotates 50 GiB Firefox accounts at 94% before Mozilla hard cutoff.',
    },
    {
      title: 'Mozilla Fastly Exit',
      sub: frame?.exitIp ?? '185.213.154.72',
      badge: `${countryFlagEmoji(frame?.exitCountryCode)} ${frame?.exitCity || frame?.exitCountryCode || 'Auto'} · ${frame?.exitLatencyMs ?? 14}ms`,
      icon: Globe,
      accent: 'from-emerald-500/22 to-teal-600/20 border-emerald-400/30 text-emerald-300',
      detail: `Active Firefox Account: ${frame?.activeAccountEmail ?? 'Standby'} · uTLS Firefox 160 fingerprint.`,
    },
  ];

  return (
    <GlassCard className="relative overflow-hidden">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Flame className="h-5 w-5 text-orange-400" />
          <h2 className="text-base font-semibold text-white">
            Live End-to-End Packet Topology
          </h2>
          <StatusPill tone="emerald" pulse>
            TUN-Free Loopback Active
          </StatusPill>
        </div>
        <div className="flex items-center gap-3 text-xs font-mono-tabular text-slate-300">
          <span className="rounded-lg bg-cyan-500/12 border border-cyan-400/20 px-2.5 py-1 text-cyan-300">
            ↑ {formatBpsToMbps(frame?.upBps ?? 0)}
          </span>
          <span className="rounded-lg bg-orange-500/12 border border-orange-400/20 px-2.5 py-1 text-orange-300">
            ↓ {formatBpsToMbps(frame?.downBps ?? 0)}
          </span>
        </div>
      </div>

      {/* Animated SVG connector stream behind stage nodes on desktop */}
      <div className="relative py-2">
        <svg
          className="pointer-events-none hidden lg:block absolute inset-x-8 top-1/2 -translate-y-1/2 h-16 w-[calc(100%-4rem)]"
          viewBox="0 0 1000 60"
          preserveAspectRatio="none"
        >
          <defs>
            <linearGradient id="foxPipeGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.35" />
              <stop offset="50%" stopColor="#a855f7" stopOpacity="0.55" />
              <stop offset="100%" stopColor="#fb923c" stopOpacity="0.65" />
            </linearGradient>
          </defs>
          <line
            x1="40"
            y1="30"
            x2="960"
            y2="30"
            stroke="url(#foxPipeGrad)"
            strokeWidth="2.5"
            strokeDasharray="6 6"
          />
          {[0, 0.33, 0.66].map((offset, i) => (
            <motion.circle
              key={i}
              r="5"
              cy="30"
              fill={i % 2 === 0 ? '#fb923c' : '#22d3ee'}
              initial={{ cx: 40, opacity: 0 }}
              animate={{ cx: [40, 960], opacity: [0, 1, 1, 0] }}
              transition={{
                duration: animDurationSec,
                repeat: Infinity,
                delay: offset * animDurationSec,
                ease: 'linear',
              }}
            />
          ))}
        </svg>

        <div className="relative z-10 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {stages.map((st, idx) => {
            const Icon = st.icon;
            const isWiseNode = idx === 3;
            return (
              <motion.button
                key={st.title}
                type="button"
                whileHover={{ y: -3 }}
                onClick={() => setSelectedStage(selectedStage === idx ? null : idx)}
                className={`text-left rounded-2xl border bg-gradient-to-br p-3.5 backdrop-blur-md transition ${st.accent} ${
                  selectedStage === idx ? 'ring-2 ring-orange-400/60' : ''
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-black/35 border border-white/10">
                    <Icon
                      className={`h-4 w-4 ${isWiseNode && isSwitchShockwave ? 'animate-spin' : ''}`}
                    />
                  </div>
                  <span className="rounded-md bg-black/40 px-2 py-0.5 text-[11px] font-mono-tabular text-slate-200 border border-white/10">
                    {st.badge}
                  </span>
                </div>
                <div className="text-sm font-semibold text-white truncate">{st.title}</div>
                <div className="mt-0.5 text-xs font-mono-tabular text-slate-300/90 truncate">
                  {st.sub}
                </div>
              </motion.button>
            );
          })}
        </div>
      </div>

      {selectedStage !== null && stages[selectedStage] && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          className="mt-3 rounded-xl border border-white/10 bg-black/35 px-4 py-2.5 text-xs text-slate-300 flex items-center justify-between gap-4"
        >
          <span>
            <strong className="text-white">{stages[selectedStage]!.title}:</strong>{' '}
            {stages[selectedStage]!.detail}
          </span>
          <button
            type="button"
            onClick={() => setSelectedStage(null)}
            className="text-slate-400 hover:text-white shrink-0"
          >
            Close
          </button>
        </motion.div>
      )}
    </GlassCard>
  );
}
