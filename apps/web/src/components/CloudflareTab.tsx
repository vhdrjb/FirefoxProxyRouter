import { useEffect, useState } from 'react';
import { CheckCircle2, Copy, Globe2, RefreshCw, ShieldAlert } from 'lucide-react';
import type { CloudflareConfig, CloudflareMode } from '@foxrouter/shared';
import { api } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';

export function CloudflareTab({
  onNotify,
}: {
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
}) {
  const [config, setConfig] = useState<CloudflareConfig | null>(null);
  const [mode, setMode] = useState<CloudflareMode>('direct_dns');
  const [rootDomain, setRootDomain] = useState('');
  const [panelHostname, setPanelHostname] = useState('');
  const [subHostname, setSubHostname] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [records, setRecords] = useState<Array<{ name: string; content: string }>>([]);
  const [diagnostics, setDiagnostics] = useState<{
    mode: string;
    panelHostname: string;
    publicIp: string;
    panelPort: number;
    dnsOnly: true;
    findings: Array<{ code: string; severity: 'error' | 'warning' | 'info'; title: string; detail: string; fix: string }>;
  } | null>(null);

  const load = async () => {
    try {
      const [status, diag] = await Promise.all([api.getCloudflareStatus(), api.getDomainDiagnostics()]);
      setConfig(status);
      setMode(status.mode === 'off' ? 'direct_dns' : status.mode);
      setRootDomain(status.rootDomain);
      setPanelHostname(status.panelHostname);
      setSubHostname(status.subHostname);
      setDiagnostics(diag);
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Could not load DNS settings');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const result = await api.saveCloudflareConfig({
        mode,
        rootDomain,
        panelHostname,
        subHostname,
        ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
      });
      setConfig(result.status);
      setRecords(result.records.map((record) => ({ name: record.name, content: record.content })));
      setApiToken('');
      const diag = await api.getDomainDiagnostics();
      setDiagnostics(diag);
      onNotify(
        'success',
        result.records.length
          ? `Saved DNS-only A record${result.records.length === 1 ? '' : 's'} to ${result.status.publicIp}`
          : 'Settings saved. Add the DNS-only A record in Cloudflare DNS.',
      );
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Could not save DNS settings');
    } finally {
      setSaving(false);
    }
  };

  const copy = async (value: string) => {
    await navigator.clipboard.writeText(value);
    onNotify('success', 'Copied to clipboard');
  };

  return (
    <div className="space-y-6">
      <GlassCard className="border-cyan-400/25 bg-gradient-to-r from-cyan-500/8 to-violet-500/8">
        <div className="flex items-start gap-3">
          <Globe2 className="mt-1 h-6 w-6 shrink-0 text-cyan-300" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold text-white">Direct Domain DNS</h2>
              <StatusPill tone="amber">DNS-only · VPS IP visible</StatusPill>
            </div>
            <p className="mt-2 max-w-3xl text-xs leading-5 text-slate-300">
              FoxRouter no longer uses Cloudflare Tunnel or Cloudflare proxying. Your hostname resolves directly to the VPS public IPv4. This exposes the VPS IP; the panel is currently served over HTTP on its configured port.
            </p>
          </div>
        </div>
      </GlassCard>

      {diagnostics?.findings.map((finding) => (
        <GlassCard key={finding.code} className="space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            {finding.severity === 'error' ? <ShieldAlert className="h-4 w-4 text-rose-300" /> : <CheckCircle2 className="h-4 w-4 text-emerald-300" />}
            {finding.title}
          </div>
          <p className="text-xs text-slate-300">{finding.detail}</p>
          <p className="text-xs text-slate-400"><strong className="text-slate-200">Next step:</strong> {finding.fix}</p>
        </GlassCard>
      ))}

      <GlassCard className="space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-white">Point your hostname at the VPS</h3>
          <p className="mt-1 text-xs text-slate-400">
            To sync automatically, use a Cloudflare API token with Zone:Read and DNS:Edit. FoxRouter creates DNS-only A records (grey cloud), never a tunnel CNAME or orange-cloud record. Without a token, enter the same A record manually in Cloudflare DNS.
          </p>
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-200">
          <input type="checkbox" checked={mode === 'direct_dns'} onChange={(event) => setMode(event.target.checked ? 'direct_dns' : 'off')} className="accent-cyan-500" />
          Enable DNS-only A record synchronization
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs text-slate-300">Cloudflare zone / root domain</label>
            <input value={rootDomain} onChange={(event) => setRootDomain(event.target.value)} placeholder="vhdrjb.ir" className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono text-sm text-white" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-300">Panel hostname</label>
            <input value={panelHostname} onChange={(event) => setPanelHostname(event.target.value)} placeholder="fx.vhdrjb.ir" className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono text-sm text-white" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-300">Optional subscription hostname</label>
            <input value={subHostname} onChange={(event) => setSubHostname(event.target.value)} placeholder="sub.vhdrjb.ir" className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono text-sm text-white" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-300">Cloudflare API token {config?.hasApiToken ? '(saved encrypted)' : '(optional)'}</label>
            <input type="password" value={apiToken} onChange={(event) => setApiToken(event.target.value)} placeholder={config?.hasApiToken ? 'Leave blank to keep the saved token' : 'Zone:Read + DNS:Edit'} className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 text-sm text-white" />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={saving} onClick={() => void save()} className="inline-flex items-center gap-2 rounded-xl bg-cyan-600 px-4 py-2 text-xs font-semibold text-white hover:bg-cyan-500 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
            {saving ? 'Saving DNS…' : 'Save & Sync DNS'}
          </button>
          <button type="button" onClick={() => void load()} className="rounded-xl border border-white/15 px-4 py-2 text-xs text-slate-200 hover:bg-white/10">Refresh</button>
        </div>
      </GlassCard>

      <GlassCard className="space-y-3">
        <h3 className="text-sm font-semibold text-white">DNS and panel address</h3>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-slate-400">VPS public IPv4</span>
          <code className="rounded bg-black/40 px-2 py-1 font-mono text-cyan-200">{config?.publicIp || 'Not detected'}</code>
          {config?.publicIp && <button type="button" onClick={() => void copy(config.publicIp)} aria-label="Copy VPS IP"><Copy className="h-3.5 w-3.5 text-slate-300" /></button>}
        </div>
        {panelHostname && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-400">Panel URL</span>
            <code className="rounded bg-black/40 px-2 py-1 font-mono text-emerald-200">http://{panelHostname}:{diagnostics?.panelPort ?? 3000}</code>
            <button type="button" onClick={() => void copy(`http://${panelHostname}:${diagnostics?.panelPort ?? 3000}`)} aria-label="Copy panel URL"><Copy className="h-3.5 w-3.5 text-slate-300" /></button>
          </div>
        )}
        {records.length > 0 && (
          <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3 text-xs">
            <div className="mb-2 font-semibold text-emerald-200">Synced records · proxy disabled</div>
            {records.map((record) => <div key={record.name} className="font-mono text-slate-300">A {record.name} → {record.content} · DNS only</div>)}
          </div>
        )}
        <p className="text-xs text-slate-400">Manual Cloudflare DNS setup: create an <code>A</code> record for <code>{panelHostname || 'your hostname'}</code> to <code>{config?.publicIp || 'your VPS public IPv4'}</code>, and set <strong>Proxy status: DNS only</strong> (grey cloud).</p>
      </GlassCard>
    </div>
  );
}
