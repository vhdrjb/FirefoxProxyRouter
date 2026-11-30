import { useEffect, useState } from 'react';
import {
  ShieldCheck,
  CloudLightning,
  CheckCircle2,
  Terminal,
  RefreshCw,
  Copy,
} from 'lucide-react';
import type { CloudflareConfig, CloudflareMode } from '@foxrouter/shared';
import { api } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';

export function CloudflareTab({
  onNotify,
}: {
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
}) {
  const [cf, setCf] = useState<CloudflareConfig | null>(null);
  const [mode, setMode] = useState<CloudflareMode>('tunnel');
  const [rootDomain, setRootDomain] = useState('');
  const [tunnelName, setTunnelName] = useState('foxrouter-vps-tunnel');
  const [apiToken, setApiToken] = useState('');
  const [tunnelToken, setTunnelToken] = useState('');
  const [accountId, setAccountId] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [panelHost, setPanelHost] = useState('');
  const [subHost, setSubHost] = useState('');
  const [cleanIpsText, setCleanIpsText] = useState('');

  const [stealthResult, setStealthResult] = useState<{
    verified: boolean;
    resolvedIps: string[];
    message: string;
  } | null>(null);
  const [fwScript, setFwScript] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadStatus = async () => {
    const s = await api.getCloudflareStatus();
    setCf(s);
    setMode(s.mode);
    setRootDomain(s.rootDomain);
    setTunnelName(s.tunnelName);
    setAccountId(s.accountId);
    setZoneId(s.zoneId);
    setPanelHost(s.panelHostname);
    setSubHost(s.subHostname);
    setCleanIpsText(s.cleanIps.join('\n'));
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    try {
      const cleanIps = cleanIpsText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await api.saveCloudflareConfig({
        mode,
        rootDomain,
        tunnelName,
        ...(apiToken ? { apiToken } : {}),
        ...(tunnelToken ? { tunnelToken } : {}),
        accountId,
        zoneId,
        panelHostname: panelHost,
        subHostname: subHost,
        cleanIps,
      });
      setCf(res.status);
      setApiToken('');
      setTunnelToken('');
      onNotify(
        'success',
        `Cloudflare Stealth updated (${res.status.mode}) — ${res.status.routes.length} ingress routes active`,
      );
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Cloudflare sync failed');
    } finally {
      setSaving(false);
    }
  };

  const handleStealthSelfTest = async () => {
    const res = await api.runStealthCheck();
    setStealthResult(res);
    await loadStatus();
    onNotify(res.verified ? 'success' : 'warning', res.message);
  };

  return (
    <div className="space-y-6">
      {/* Hero Stealth Shield Banner */}
      <GlassCard
        className={
          cf?.mode !== 'off'
            ? 'border-emerald-400/40 bg-gradient-to-r from-emerald-500/10 via-cyan-500/8 to-violet-500/10'
            : ''
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-emerald-500/18 border border-emerald-400/35">
              <ShieldCheck className="h-6 w-6 text-emerald-400" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-bold text-white">
                  Ubuntu VPS IP Cloaking &amp; Cloudflare Tunnel Shield
                </h2>
                <StatusPill
                  tone={cf?.mode === 'tunnel' ? 'emerald' : cf?.mode === 'cdn_origin_lock' ? 'amber' : 'slate'}
                  pulse={cf?.tunnelStatus === 'healthy'}
                >
                  {cf?.mode === 'tunnel'
                    ? `cloudflared ${cf.tunnelStatus} (${cf.connectedEdgePops.length} Edge PoPs)`
                    : cf?.mode === 'cdn_origin_lock'
                      ? 'Orange-Cloud CDN + Origin Lock'
                      : 'Direct VPS Mode'}
                </StatusPill>
              </div>
              <p className="mt-1 text-xs text-slate-300 max-w-2xl">
                Cloaks your Ubuntu server behind Cloudflare&apos;s Anycast network (<code className="text-cyan-300">AS13335</code>) with zero open public inbound ports when using <strong>Cloudflare Tunnel</strong> (<code className="text-orange-300">cloudflared</code>).
              </p>
              {cf && cf.connectedEdgePops.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {cf.connectedEdgePops.map((pop) => (
                    <span
                      key={pop}
                      className="rounded-md bg-black/45 border border-emerald-400/25 px-2 py-0.5 text-[11px] font-mono-tabular text-emerald-300"
                    >
                      QUIC · {pop}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleStealthSelfTest()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/35 px-3.5 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Run DNS Stealth Self-Test
            </button>
            <button
              type="button"
              onClick={async () => {
                const script = await api.getFirewallScript(22);
                setFwScript(script);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/6 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/12"
            >
              <Terminal className="h-3.5 w-3.5" />
              UFW Lockdown Script
            </button>
          </div>
        </div>

        {stealthResult && (
          <div className="mt-4 rounded-xl border border-emerald-400/30 bg-black/40 p-3 text-xs flex items-center gap-2.5 text-emerald-200">
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
            <span>{stealthResult.message}</span>
          </div>
        )}
      </GlassCard>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        {/* Configuration Wizard */}
        <GlassCard className="xl:col-span-2 space-y-4 text-xs">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <CloudLightning className="h-4 w-4 text-amber-400" />
            Cloudflare Tunnel &amp; Domain Provisioner
          </h3>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {[
              {
                id: 'tunnel',
                title: 'Cloudflare Tunnel (Recommended)',
                desc: 'Zero open public ports on VPS',
              },
              {
                id: 'cdn_origin_lock',
                title: 'Orange-Cloud Proxy (:443)',
                desc: 'UFW locked to CF Anycast CIDRs',
              },
              {
                id: 'off',
                title: 'Off (Direct VPS IP)',
                desc: 'For raw REALITY / WireGuard only',
              },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setMode(m.id as CloudflareMode)}
                className={`text-left rounded-xl border p-3 transition ${
                  mode === m.id
                    ? 'border-amber-400/55 bg-amber-500/12'
                    : 'border-white/10 bg-black/35 hover:border-white/20'
                }`}
              >
                <div className="font-semibold text-white">{m.title}</div>
                <div className="mt-0.5 text-[11px] text-slate-400">{m.desc}</div>
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-slate-300 mb-1">Root Domain</label>
              <input
                type="text"
                value={rootDomain}
                onChange={(e) => setRootDomain(e.target.value)}
                placeholder="yourdomain.com"
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-white font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Named Tunnel Identifier</label>
              <input
                type="text"
                value={tunnelName}
                onChange={(e) => setTunnelName(e.target.value)}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-white font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-slate-300 mb-1">Panel Public Hostname</label>
              <input
                type="text"
                value={panelHost}
                onChange={(e) => setPanelHost(e.target.value)}
                placeholder="panel.yourdomain.com"
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-white font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Subscription Public Hostname</label>
              <input
                type="text"
                value={subHost}
                onChange={(e) => setSubHost(e.target.value)}
                placeholder="sub.yourdomain.com"
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-white font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-slate-300 mb-1">
                Cloudflare API Token {cf?.hasApiToken && '(Stored AES-256)'}
              </label>
              <input
                type="password"
                value={apiToken}
                onChange={(e) => setApiToken(e.target.value)}
                placeholder={cf?.hasApiToken ? '•••••••• (Encrypted)' : 'Zone:DNS + Tunnel:Edit'}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Account ID (Auto-detected if blank)</label>
              <input
                type="text"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                placeholder="Optional — auto-resolved from Zone"
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 text-white font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Zone ID (Auto-detected if blank)</label>
              <input
                type="text"
                value={zoneId}
                onChange={(e) => setZoneId(e.target.value)}
                placeholder="Optional — auto-resolved from Domain"
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 text-white font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label className="block text-slate-300 mb-1">
              Or Paste Standalone cloudflared Tunnel Token (<code className="text-amber-300">eyJh...</code>)
            </label>
            <input
              type="password"
              value={tunnelToken}
              onChange={(e) => setTunnelToken(e.target.value)}
              placeholder={cf?.hasTunnelToken ? '•••••••• (Tunnel Token Saved)' : 'Optional if using API Token above'}
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-white font-mono-tabular"
            />
          </div>

          <div>
            <label className="block text-slate-300 mb-1">
              Clean Cloudflare Anycast IPs / Domains (Multiplies Client Subscription Endpoints)
            </label>
            <textarea
              rows={3}
              value={cleanIpsText}
              onChange={(e) => setCleanIpsText(e.target.value)}
              placeholder={'104.16.132.229\n172.67.74.226'}
              className="w-full rounded-xl border border-white/12 bg-black/40 p-3 font-mono-tabular text-white"
            />
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="w-full rounded-xl bg-gradient-to-r from-amber-500 via-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white shadow-lg shadow-orange-500/20"
          >
            {saving ? 'Provisioning Cloudflare Tunnel & Proxied CNAMEs...' : 'Save & Sync Cloudflare Stealth'}
          </button>
        </GlassCard>

        {/* Active Tunnel Ingress Table & UFW Script */}
        <div className="space-y-5">
          <GlassCard>
            <h3 className="text-sm font-semibold text-white mb-3">
              Active Tunnel Ingress Routes ({cf?.routes.length ?? 0})
            </h3>
            <div className="space-y-2.5 text-xs">
              {(cf?.routes ?? []).map((r) => (
                <div
                  key={r.id}
                  className="rounded-xl border border-white/10 bg-black/35 p-3 space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-emerald-300 font-mono-tabular">
                      https://{r.hostname}
                    </span>
                    {r.http2Origin && <StatusPill tone="violet">H2 gRPC</StatusPill>}
                  </div>
                  <div className="text-[11px] font-mono-tabular text-slate-400">
                    → {r.localTargetUrl} ({r.serviceType})
                  </div>
                </div>
              ))}
              {(!cf || cf.routes.length === 0) && (
                <p className="text-xs text-slate-400">
                  No active Cloudflare Tunnel routes yet. Save domain configuration to generate automatic routes.
                </p>
              )}
            </div>
          </GlassCard>

          {fwScript && (
            <GlassCard>
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-white">Ubuntu UFW Lockdown Script</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(fwScript);
                    onNotify('success', 'Copied UFW lockdown script');
                  }}
                  className="inline-flex items-center gap-1 text-xs text-cyan-300 hover:text-white"
                >
                  <Copy className="h-3.5 w-3.5" /> Copy
                </button>
              </div>
              <pre className="max-h-56 overflow-y-auto rounded-xl bg-black/60 p-3 text-[11px] text-slate-300">
                {fwScript}
              </pre>
            </GlassCard>
          )}
        </div>
      </div>
    </div>
  );
}
