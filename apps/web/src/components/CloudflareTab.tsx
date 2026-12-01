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
  const [restartingTunnel, setRestartingTunnel] = useState(false);
  const [diagnostics, setDiagnostics] = useState<{
    mode: string;
    tunnelStatus: string;
    hostnames: string[];
    readiness?: { readyConnections: number; external: boolean; originPort: number };
    findings: Array<{
      code: string;
      severity: 'error' | 'warning' | 'info';
      title: string;
      detail: string;
      fix: string;
    }>;
  } | null>(null);

  const loadStatus = async () => {
    const s = await api.getCloudflareStatus();
    api
      .getDomainDiagnostics()
      .then(setDiagnostics)
      .catch(() => setDiagnostics(null));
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

  const handleRestartTunnel = async () => {
    setRestartingTunnel(true);
    try {
      const res = await api.restartTunnelConnector();
      setCf(res.status);
      const d = await api.getDomainDiagnostics();
      setDiagnostics(d);
      onNotify(
        res.readiness.readyConnections > 0 ? 'success' : 'warning',
        res.readiness.readyConnections > 0
          ? `cloudflared connected (${res.readiness.readyConnections} edge conns) — domain should load`
          : 'Connector still offline. On the VPS run: sudo foxrouter tunnel-start',
      );
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Could not restart the tunnel connector');
    } finally {
      setRestartingTunnel(false);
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
                // Tunnel mode only opens SSH and never resets existing UFW rules.
                const script = await api.getFirewallScript(22, mode !== 'tunnel');
                setFwScript(script);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/6 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/12"
            >
              <Terminal className="h-3.5 w-3.5" />
              Firewall Script (Tunnel: SSH only)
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

      {/* Domain Error 1003 / 1033 Diagnostics — explains exactly why a domain fails */}
      {diagnostics && diagnostics.findings.length > 0 && (
        <GlassCard className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-cyan-400" />
              Domain Troubleshooting (Error 1003 / 1033 / 502)
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              {diagnostics.readiness && (
                <StatusPill
                  tone={
                    diagnostics.readiness.readyConnections > 0
                      ? 'emerald'
                      : diagnostics.mode === 'tunnel'
                        ? 'rose'
                        : 'slate'
                  }
                  pulse={diagnostics.readiness.readyConnections > 0}
                >
                  {diagnostics.readiness.readyConnections > 0
                    ? `Tunnel ready · ${diagnostics.readiness.readyConnections} conn (origin :${diagnostics.readiness.originPort})`
                    : `Tunnel not connected · 0 conns (Error 1033)`}
                </StatusPill>
              )}
              {diagnostics.mode === 'tunnel' && (
                <button
                  type="button"
                  disabled={restartingTunnel}
                  onClick={() => void handleRestartTunnel()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${restartingTunnel ? 'animate-spin' : ''}`} />
                  {restartingTunnel ? 'Connecting…' : 'Start / Restart Tunnel Connector'}
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  const d = await api.getDomainDiagnostics();
                  setDiagnostics(d);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/6 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Re-check
              </button>
            </div>
          </div>
          <div className="space-y-2">
            {diagnostics.findings.map((f) => (
              <div
                key={f.code}
                className={`rounded-xl border p-3 text-[11px] space-y-1 ${
                  f.severity === 'error'
                    ? 'border-rose-400/35 bg-rose-500/10'
                    : f.severity === 'warning'
                      ? 'border-amber-400/35 bg-amber-500/10'
                      : 'border-emerald-400/30 bg-emerald-500/8'
                }`}
              >
                <div
                  className={`font-semibold ${
                    f.severity === 'error'
                      ? 'text-rose-200'
                      : f.severity === 'warning'
                        ? 'text-amber-200'
                        : 'text-emerald-200'
                  }`}
                >
                  {f.title}
                </div>
                <div className="text-slate-300">{f.detail}</div>
                <div className="text-slate-400">
                  <span className="font-semibold text-slate-200">Fix: </span>
                  {f.fix}
                </div>
              </div>
            ))}
          </div>
        </GlassCard>
      )}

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

          {mode === 'cdn_origin_lock' && (
            <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-3 text-[11px] text-amber-200 space-y-1.5">
              <div className="font-semibold">Orange-Cloud CDN mode requires a Cloudflare-compatible origin port</div>
              <div>
                Cloudflare proxies only these HTTP/HTTPS ports:{' '}
                <code className="text-amber-100">80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096</code>.
                The Panel port <code className="text-amber-100">:3000</code> is <strong>not</strong> proxied — pointing
                a domain at <code className="text-amber-100">:3000</code> returns Cloudflare Error{' '}
                <code className="text-rose-300">1003</code> / <code className="text-rose-300">522</code>.
              </div>
              <div>
                Save &amp; Sync now creates proxied <code className="text-amber-100">A</code> records (orange cloud →
                VPS public IP) for every hostname. Open the origin on a compatible port, e.g.{' '}
                <code className="text-amber-100">sudo foxrouter expose-public --port 8080</code>, and add an origin
                rule / <code className="text-amber-100">:8080</code> back to <code className="text-amber-100">127.0.0.1:3000</code>.
              </div>
            </div>
          )}

          {mode === 'tunnel' && (
            <div className="rounded-xl border border-emerald-400/25 bg-emerald-500/8 p-3 text-[11px] text-emerald-200">
              Tunnel mode publishes <code className="text-emerald-100">https://&lt;hostname&gt;</code> on Cloudflare&apos;s
              edge with <strong>zero open VPS ports</strong>. Proxied <code className="text-emerald-100">CNAME</code>s to{' '}
              <code className="text-emerald-100">&lt;tunnel-id&gt;.cfargotunnel.com</code> are created automatically and
              conflicting A/AAAA records on the same hostname are replaced (fixes Error 1003 / 1033).
            </div>
          )}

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
