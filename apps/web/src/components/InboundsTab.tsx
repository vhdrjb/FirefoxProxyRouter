import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Plus,
  QrCode,
  Copy,
  Trash2,
  UserPlus,
  Shield,
  ChevronDown,
  ChevronUp,
  Download,
  Activity,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  Info,
  MinusCircle,
  Lock,
} from 'lucide-react';
import type { ProxyPool, StreamSecurity, StreamTransport, V2RayProtocol } from '@foxrouter/shared';
import {
  api,
  type EnrichedV2RayClient,
  type EnrichedV2RayInbound,
  type InboundDiagnosticsResult,
  type VlessConfigTestResult,
  type ConvertInboundToRealityResult,
  formatBytes,
} from '../lib/api.js';
import { GlassCard, ModalDialog, StatusPill } from './Primitives.js';

const PRESETS = [
  {
    name: 'VLESS + XHTTP',
    remark: 'VLESS-XHTTP',
    port: 24090,
    protocol: 'vless' as V2RayProtocol,
    transport: 'xhttp' as StreamTransport,
    security: 'none' as StreamSecurity,
    path: '/xhttp-stealth',
  },
  {
    name: 'VLESS + WebSocket',
    remark: 'VLESS-WS',
    port: 24091,
    protocol: 'vless' as V2RayProtocol,
    transport: 'ws' as StreamTransport,
    security: 'none' as StreamSecurity,
    path: '/ws-edge',
  },
  {
    name: 'Direct Stealth · VLESS + TCP + REALITY',
    remark: 'Direct-VLESS-REALITY',
    port: 8443,
    protocol: 'vless' as V2RayProtocol,
    transport: 'tcp' as StreamTransport,
    security: 'reality' as StreamSecurity,
    path: '/',
  },
  {
    name: 'QUIC Turbo · Hysteria2',
    remark: 'UDP-Hysteria2',
    port: 9443,
    protocol: 'hysteria' as V2RayProtocol,
    transport: 'quic' as StreamTransport,
    security: 'tls' as StreamSecurity,
    path: '/',
  },
];

export function InboundsTab({
  onNotify,
}: {
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
}) {
  const [inbounds, setInbounds] = useState<EnrichedV2RayInbound[]>([]);
  const [pools, setPools] = useState<ProxyPool[]>([]);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({ 1: true, 2: true });

  const [createOpen, setCreateOpen] = useState(false);
  const [remark, setRemark] = useState('VLESS-XHTTP');
  const [port, setPort] = useState(24090);
  const [protocol, setProtocol] = useState<V2RayProtocol>('vless');
  const [transport, setTransport] = useState<StreamTransport>('xhttp');
  const [security, setSecurity] = useState<StreamSecurity>('none');
  const [pathVal, setPathVal] = useState('/xhttp-stealth');
  const [sni, setSni] = useState('www.microsoft.com');
  const [realityShortId, setRealityShortId] = useState('');
  const [realityFingerprint, setRealityFingerprint] = useState('chrome');
  const [targetPoolId, setTargetPoolId] = useState('pool-default');
  const [creatingInbound, setCreatingInbound] = useState(false);
  const [diagnosticsInbound, setDiagnosticsInbound] = useState<EnrichedV2RayInbound | null>(null);
  const [diagnosticsResult, setDiagnosticsResult] = useState<InboundDiagnosticsResult | null>(null);
  const [diagnosticsError, setDiagnosticsError] = useState('');
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [vlessTestOpen, setVlessTestOpen] = useState(false);
  const [vlessTestInput, setVlessTestInput] = useState('');
  const [vlessTestTarget, setVlessTestTarget] = useState('https://api.ipify.org/');
  const [vlessTestResult, setVlessTestResult] = useState<VlessConfigTestResult | null>(null);
  const [vlessTestError, setVlessTestError] = useState('');
  const [vlessTestRunning, setVlessTestRunning] = useState(false);
  const [convertTarget, setConvertTarget] = useState<EnrichedV2RayInbound | null>(null);
  const [convertSni, setConvertSni] = useState('www.microsoft.com');
  const [converting, setConverting] = useState(false);
  const [convertError, setConvertError] = useState('');
  const [convertResult, setConvertResult] = useState<ConvertInboundToRealityResult | null>(null);

  const [addClientInboundId, setAddClientInboundId] = useState<number | null>(null);
  const [newClientEmail, setNewClientEmail] = useState('');
  const [newClientQuotaGb, setNewClientQuotaGb] = useState(50);

  const [shareModalClient, setShareModalClient] = useState<{
    inbound: EnrichedV2RayInbound;
    client: EnrichedV2RayClient;
  } | null>(null);

  const reload = async () => {
    const [inbRes, poolRes] = await Promise.all([api.getInbounds(), api.getPools()]);
    setInbounds(inbRes.inbounds);
    setPools(poolRes.pools);
  };

  useEffect(() => {
    void reload();
  }, []);

  const copyText = (txt: string, label: string) => {
    void navigator.clipboard.writeText(txt);
    onNotify('success', `Copied ${label} to clipboard`);
  };

  const showDiagnostics = async (inbound: EnrichedV2RayInbound) => {
    setDiagnosticsInbound(inbound);
    setDiagnosticsResult(null);
    setDiagnosticsError('');
    setLoadingDiagnostics(true);
    try {
      setDiagnosticsResult(await api.diagnoseInbound(inbound.id));
    } catch (error) {
      setDiagnosticsError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingDiagnostics(false);
    }
  };

  const downloadDiagnostics = () => {
    if (!diagnosticsResult || !diagnosticsInbound) return;
    const blob = new Blob([JSON.stringify(diagnosticsResult, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `foxrouter-inbound-${diagnosticsInbound.id}-diagnostics.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const runVlessConfigTest = async () => {
    if (vlessTestRunning || !vlessTestInput.trim()) return;
    setVlessTestRunning(true);
    setVlessTestError('');
    setVlessTestResult(null);
    try {
      setVlessTestResult(await api.testVlessConfig(vlessTestInput.trim(), vlessTestTarget.trim() || undefined));
    } catch (error) {
      setVlessTestError(error instanceof Error ? error.message : String(error));
    } finally {
      setVlessTestRunning(false);
    }
  };

  const downloadVlessTestResult = () => {
    if (!vlessTestResult) return;
    const blob = new Blob([JSON.stringify(vlessTestResult, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'foxrouter-vless-config-test.json';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const startConvert = (inb: EnrichedV2RayInbound) => {
    setConvertTarget(inb);
    setConvertSni('www.microsoft.com');
    setConverting(false);
    setConvertError('');
    setConvertResult(null);
  };

  const closeConvert = () => {
    if (converting) return;
    setConvertTarget(null);
    setConvertError('');
    setConvertResult(null);
  };

  const runConvert = async () => {
    if (!convertTarget || converting) return;
    setConverting(true);
    setConvertError('');
    try {
      const result = await api.convertInboundToReality(convertTarget.id, convertSni);
      setConvertResult(result);
      await reload();
    } catch (error) {
      setConvertError(error instanceof Error ? error.message : String(error));
    } finally {
      setConverting(false);
    }
  };

  const testConvertedLink = (uri: string) => {
    setVlessTestInput(uri);
    setVlessTestResult(null);
    setVlessTestError('');
    setConvertResult(null);
    setConvertTarget(null);
    setVlessTestOpen(true);
  };

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setRemark(p.remark);
    setPort(p.port);
    setProtocol(p.protocol);
    setTransport(p.transport);
    setSecurity(p.security);
    setPathVal(p.path);
  };

  const handleCreateInbound = async () => {
    if (creatingInbound) return;
    setCreatingInbound(true);
    try {
      await api.createInbound({
        remark,
        port,
        protocol,
        transport,
        security,
        path: pathVal,
        sni,
        // REALITY keypair + shortId are generated server-side (3x-ui semantics);
        // the private key never leaves the server.
        realityShortId: security === 'reality' ? realityShortId.trim() : '',
        fingerprint: security === 'reality' ? realityFingerprint : undefined,
        targetPoolId,
        clients: [
          {
            email: `user-${Date.now().toString().slice(-4)}@foxrouter.io`,
            flow: security === 'reality' ? 'xtls-rprx-vision' : '',
          },
        ],
      });
      setCreateOpen(false);
      onNotify('success', `Created ${protocol.toUpperCase()} inbound "${remark}" & synced its native engine`);
      await reload();
    } catch (err) {
      onNotify(
        'warning',
        err instanceof Error ? `Inbound creation failed: ${err.message}` : 'Inbound creation failed. Check the panel logs.',
      );
    } finally {
      setCreatingInbound(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">
            Native Multi-Protocol Inbounds ({inbounds.length})
          </h2>
          <p className="text-xs text-slate-400">
            Xray: VLESS, VMess, Trojan, Shadowsocks, HTTP, tunnel · sing-box: Hysteria2, TUIC, mixed · MTProto is not installed
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setVlessTestOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/30 bg-cyan-500/12 px-4 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-500/20"
          >
            <ShieldCheck className="h-4 w-4" />
            Test VLESS Config
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-orange-500/20 hover:brightness-110"
          >
            <Plus className="h-4 w-4" />
            New Native Inbound
          </button>
        </div>
      </div>

      <div className="space-y-4">
        {inbounds.map((inb) => {
          const isExpanded = Boolean(expandedIds[inb.id]);

          return (
            <GlassCard key={inb.id} className="p-0 overflow-hidden">
              <div className="p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-lg bg-orange-500/18 border border-orange-400/30 px-2.5 py-0.5 text-xs font-bold uppercase text-orange-300">
                      {inb.protocol}
                    </span>
                    <h3 className="text-base font-semibold text-white">{inb.remark}</h3>
                    <StatusPill tone="cyan" pulse={inb.enable}>
                      {inb.listen}:{inb.port} ({inb.security.toUpperCase()})
                    </StatusPill>
                    <span className="rounded bg-white/8 px-2 py-0.5 text-[11px] font-mono-tabular text-slate-300">
                      {inb.transport.toUpperCase()} → {inb.targetPoolId}
                    </span>
                  </div>
                  <div className="mt-1.5 text-xs text-slate-400 font-mono-tabular">
                    <span>Clients: {inb.clients.length}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void showDiagnostics(inb)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-500/20"
                  >
                    <Activity className="h-3.5 w-3.5" />
                    Test & Logs
                  </button>
                  {inb.protocol === 'vless' && inb.security === 'none' && (
                    <button
                      type="button"
                      onClick={() => startConvert(inb)}
                      title="Plain VLESS is rejected by current Xray-core clients — switch this inbound to VLESS+REALITY"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/25"
                    >
                      <Lock className="h-3.5 w-3.5" />
                      Enable REALITY
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAddClientInboundId(inb.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/30 bg-cyan-500/12 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/22"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    Add Client
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedIds((prev) => ({ ...prev, [inb.id]: !isExpanded }))
                    }
                    className="rounded-xl border border-white/10 bg-white/6 p-2 text-slate-300 hover:text-white"
                  >
                    {isExpanded ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.deleteInbound(inb.id);
                      onNotify('info', `Deleted inbound ${inb.remark}`);
                      await reload();
                    }}
                    className="rounded-xl border border-rose-500/20 bg-rose-500/10 p-2 text-rose-300 hover:bg-rose-500/20"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div className="border-t border-white/8 bg-black/30 px-5 py-3.5">
                  <div className="space-y-2">
                    {inb.clients.map((cli) => (
                      <div
                        key={cli.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/8 bg-white/[0.02] px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-white">{cli.email}</span>
                            <StatusPill tone={cli.online ? 'emerald' : 'slate'} pulse={cli.online}>
                              {cli.online ? 'Online' : 'Idle'}
                            </StatusPill>
                            <span className="font-mono-tabular text-slate-400">
                              SubID: {cli.subId}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono-tabular text-[11px] text-slate-400">
                            Used: {formatBytes(cli.upBytes + cli.downBytes)} /{' '}
                            {cli.totalBytes > 0 ? formatBytes(cli.totalBytes) : 'Unlimited'}
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setShareModalClient({ inbound: inb, client: cli })}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-orange-500/18 border border-orange-400/30 px-2.5 py-1.5 font-medium text-orange-200 hover:bg-orange-500/28"
                          >
                            <QrCode className="h-3.5 w-3.5" />
                            QR &amp; Share Links ({cli.links.length})
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              copyText(
                                `${window.location.origin}/sub/${cli.subId}`,
                                'Subscription URL',
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2.5 py-1.5 text-slate-200 hover:bg-white/12"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            Sub URL
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.deleteInboundClient(inb.id, cli.id);
                              await reload();
                            }}
                            className="rounded-lg p-1.5 text-rose-400 hover:bg-rose-500/15"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </GlassCard>
          );
        })}
      </div>

      <ModalDialog
        open={diagnosticsInbound !== null}
        onClose={() => {
          setDiagnosticsInbound(null);
          setDiagnosticsResult(null);
          setDiagnosticsError('');
        }}
        title={`Inbound diagnostics · ${diagnosticsInbound?.remark ?? ''}`}
        subtitle="Local listener test and recent native-engine output"
        maxWidthClass="max-w-3xl"
      >
        <div className="space-y-4 text-xs">
          <p className="rounded-lg border border-cyan-400/20 bg-cyan-500/5 px-3 py-2 text-cyan-100">
            This test runs on the VPS. It checks whether the listener accepts a local TCP connection; it cannot verify external routing, your provider firewall, or a client handshake.
          </p>
          {loadingDiagnostics && <p className="text-slate-300">Running local listener test and collecting logs…</p>}
          {diagnosticsError && (
            <p className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-rose-200">
              Diagnostics request failed: {diagnosticsError}
            </p>
          )}
          {diagnosticsResult && (
            <>
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded-lg border border-white/10 bg-black/30 p-3">
                  <div className="text-slate-400">Engine</div>
                  <div className="mt-1 font-semibold text-white">{diagnosticsResult.engine}</div>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/30 p-3">
                  <div className="text-slate-400">Engine process</div>
                  <div className={diagnosticsResult.processRunning ? 'mt-1 font-semibold text-emerald-300' : 'mt-1 font-semibold text-rose-300'}>
                    {diagnosticsResult.processRunning === null ? 'Not available' : diagnosticsResult.processRunning ? 'Running' : 'Not running'}
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/30 p-3">
                  <div className="text-slate-400">Local listener</div>
                  <div className={diagnosticsResult.probe.ok === true ? 'mt-1 font-semibold text-emerald-300' : diagnosticsResult.probe.ok === false ? 'mt-1 font-semibold text-rose-300' : 'mt-1 font-semibold text-amber-200'}>
                    {diagnosticsResult.probe.ok === true ? `Reachable at ${diagnosticsResult.probe.endpoint}` : diagnosticsResult.probe.ok === false ? `Unreachable at ${diagnosticsResult.probe.endpoint}` : 'Probe unavailable'}
                  </div>
                </div>
              </div>
              <p className="text-slate-300">{diagnosticsResult.probe.note}</p>
              {diagnosticsResult.probe.error && (
                <p className="font-mono text-rose-300">Probe error: {diagnosticsResult.probe.error}</p>
              )}
              {diagnosticsResult.reason && <p className="text-amber-200">{diagnosticsResult.reason}</p>}
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold text-white">Recent engine log (bounded local tail)</div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => copyText(diagnosticsResult.logs, 'engine logs')} className="rounded-lg border border-white/12 px-2.5 py-1.5 text-slate-200 hover:bg-white/10">Copy logs</button>
                  <button type="button" onClick={downloadDiagnostics} className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/25 px-2.5 py-1.5 text-cyan-200 hover:bg-cyan-500/10"><Download className="h-3.5 w-3.5" />Download</button>
                </div>
              </div>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-white/10 bg-black/60 p-3 font-mono text-[11px] text-slate-300">{diagnosticsResult.logs || 'No engine logs captured yet.'}</pre>
              <div className="text-[11px] text-slate-500">Collected {new Date(diagnosticsResult.checkedAt).toLocaleString()} · logs stay on this VPS unless you download or share them.</div>
            </>
          )}
        </div>
      </ModalDialog>

      {/* Guided Inbound Creator Modal */}
      <ModalDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create V2Ray / 3x-ui Inbound"
        subtitle="Select a 1-click stealth preset or customize any protocol & transport"
        maxWidthClass="max-w-2xl"
      >
        <div className="space-y-4 text-xs">
          <div>
            <div className="text-slate-300 font-medium mb-2">1-Click Smart Presets</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {PRESETS.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className="text-left rounded-xl border border-white/12 bg-black/35 p-2.5 hover:border-orange-400/50 transition"
                >
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <Shield className="h-3.5 w-3.5 text-orange-400 shrink-0" />
                    <span className="truncate">{p.name}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-slate-300 mb-1">Remark</label>
              <input
                type="text"
                value={remark}
                onChange={(e) => setRemark(e.target.value)}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Protocol</label>
              <select
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as V2RayProtocol)}
                className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
              >
                {[
                  'vless',
                  'vmess',
                  'trojan',
                  'shadowsocks',
                  'hysteria',
                  'tuic',
                  'mtproto',
                  'mixed',
                  'http',
                  'tunnel',
                ].map((pr) => (
                  <option key={pr} value={pr}>
                    {pr.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Public Listen Port</label>
              <p className="mb-1 text-[11px] text-slate-500">Direct VPS listener. Allow this port/protocol in your VPS firewall; keep SSH (usually port 22) open.</p>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
              />
            </div>
          </div>

          {['hysteria', 'tuic', 'mixed'].includes(protocol) && (
            <p className="rounded-lg border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-xs text-amber-200">
              This protocol runs on sing-box. Expiry is enforced, but this bundled sing-box build does not report per-client traffic, so clients with byte quotas are rejected and live user traffic/online stats are unavailable.
            </p>
          )}
          {protocol === 'mtproto' && (
            <p className="rounded-lg border border-red-400/25 bg-red-400/5 px-3 py-2 text-xs text-red-200">
              MTProto is not yet supported by a native runtime; creation will be rejected until one is installed.
            </p>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-slate-300 mb-1">Transport</label>
              <select
                value={transport}
                onChange={(e) => setTransport(e.target.value as StreamTransport)}
                className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
              >
                {['xhttp', 'ws', 'grpc', 'httpupgrade', 'tcp', 'quic', 'kcp', 'raw'].map((tr) => (
                  <option key={tr} value={tr}>
                    {tr.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Security</label>
              <select
                value={security}
                onChange={(e) => setSecurity(e.target.value as StreamSecurity)}
                className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
              >
                <option value="none">None</option>
                <option value="reality">XTLS-REALITY</option>
                <option value="tls">TLS</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Target Firefox Pool</label>
              <select
                value={targetPoolId}
                onChange={(e) => setTargetPoolId(e.target.value)}
                className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
              >
                {pools.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (:{p.listenPort})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-slate-300 mb-1">Path / SNI</label>
              <input
                type="text"
                value={security === 'reality' ? sni : pathVal}
                onChange={(e) =>
                  security === 'reality' ? setSni(e.target.value) : setPathVal(e.target.value)
                }
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
              />
            </div>
          </div>

          {security === 'reality' && (
            <div className="space-y-3 rounded-xl border border-violet-400/25 bg-violet-500/10 p-3">
              <p className="text-[11px] leading-snug text-violet-100/90">
                The REALITY keypair is generated on this server at creation time (same flow as 3x-ui&apos;s
                “Get New Cert”) and the private key never leaves it. Share links carry only the public key.
                Clients default to the <span className="font-mono-tabular">xtls-rprx-vision</span> flow.
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-slate-300 mb-1">uTLS fingerprint</label>
                  <select
                    value={realityFingerprint}
                    onChange={(e) => setRealityFingerprint(e.target.value)}
                    className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
                  >
                    {['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random'].map((fp) => (
                      <option key={fp} value={fp}>
                        {fp}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">Short ID (optional)</label>
                  <input
                    type="text"
                    value={realityShortId}
                    onChange={(e) => setRealityShortId(e.target.value)}
                    placeholder="leave blank for a random one"
                    className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
                  />
                </div>
              </div>
            </div>
          )}



          {protocol === 'vless' && security === 'none' && (
            <p className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-100">
              Plain VLESS has no encryption layer — current Xray-core clients (v26.7.11+, e.g. v2rayNG) refuse to use it
              with a public IP address. Pick REALITY or TLS, or the generated link will fail on the phone with
              “vless without TLS or other encryption is prohibited”.
            </p>
          )}

          <button
            type="button"
            onClick={() => void handleCreateInbound()}
            disabled={creatingInbound}
            className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white disabled:cursor-wait disabled:opacity-60"
          >
            {creatingInbound ? 'Provisioning…' : 'Provision Inbound & Wire to Firefox Account Chain'}
          </button>
        </div>
      </ModalDialog>

      {/* Enable REALITY Modal */}
      <ModalDialog
        open={convertTarget !== null}
        onClose={closeConvert}
        title={`Enable REALITY · ${convertTarget?.remark ?? ''}`}
        subtitle="Fix a plain-VLESS inbound that current Xray-core clients refuse to use"
        maxWidthClass="max-w-2xl"
      >
        {convertResult ? (
          <div className="space-y-4 text-xs">
            <div className="flex items-start gap-3 rounded-xl border border-emerald-400/30 bg-emerald-500/10 p-4">
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-300" />
              <div>
                <div className="text-sm font-bold text-emerald-200">
                  REALITY enabled on port {convertResult.inbound.port} ({convertResult.inbound.transport.toUpperCase()})
                </div>
                <div className="mt-1 text-[11px] leading-relaxed text-emerald-100/80">
                  Xray was reloaded with the new config. The old client link no longer works —
                  copy the new link below into v2rayNG. The REALITY private key stays on this server and is never shown here.
                </div>
                {convertResult.transportChanged && (
                  <div className="mt-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2 py-1.5 text-amber-100">
                    Transport auto-switched {convertResult.transportChanged.from.toUpperCase()} → {convertResult.transportChanged.to.toUpperCase()} (REALITY does not run over {convertResult.transportChanged.from.toUpperCase()}).
                  </div>
                )}
              </div>
            </div>

            {convertResult.links.map((link) => (
              <div key={link.subId} className="rounded-xl border border-white/10 bg-black/40 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-semibold text-white">{link.email}</div>
                  <div className="flex gap-2">
                    {link.uri && (
                      <>
                        <button type="button" onClick={() => copyText(link.uri!, 'client link')} className="rounded-lg border border-white/15 px-2.5 py-1.5 text-slate-200 hover:bg-white/10">Copy</button>
                        <button type="button" onClick={() => testConvertedLink(link.uri!)} className="rounded-lg border border-cyan-400/30 bg-cyan-500/10 px-2.5 py-1.5 text-cyan-100 hover:bg-cyan-500/20">Test this link</button>
                      </>
                    )}
                  </div>
                </div>
                {link.uri && (
                  <div className="mt-2 break-all rounded-lg border border-white/8 bg-black/50 p-2 font-mono text-[10px] leading-snug text-slate-400">{link.uri}</div>
                )}
              </div>
            ))}

            <div className="flex justify-end">
              <button type="button" onClick={closeConvert} className="rounded-xl border border-white/12 px-4 py-2 text-slate-200 hover:bg-white/10">Done</button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <p className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 leading-relaxed text-amber-100">
              <span className="font-semibold">Why this is needed:</span> this inbound uses plain VLESS, which current
              Xray-core clients (v2rayNG ≥ core 26.7.11) refuse to send to a public IP — “vless without TLS or other
              encryption is prohibited”. Enabling REALITY makes the inbound indistinguishable from an ordinary
              TLS website again.
            </p>
            <ul className="list-inside list-disc space-y-1 text-slate-300">
              <li>A fresh X25519 keypair is generated on this server; the private key never leaves it.</li>
              <li>All existing clients keep their UUID, email and subscription ID — but <span className="font-semibold text-white">their share links change</span> and the old ones stop working.</li>
              <li><span className="font-semibold text-white">WebSocket / HTTPUpgrade switch to XHTTP automatically</span> (REALITY only runs over RAW, XHTTP and gRPC). TCP/RAW, XHTTP and gRPC keep their transport.</li>
              <li>SNI / dest below must be a real site the server can reach for camouflage (TLS 1.3 + HTTP/2, not a redirect).</li>
            </ul>
            <div>
              <label className="mb-1 block text-slate-300">SNI / camouflage site (dest)</label>
              <input
                type="text"
                value={convertSni}
                onChange={(e) => setConvertSni(e.target.value)}
                spellCheck={false}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white outline-none focus:border-emerald-400/40"
              />
              <p className="mt-1 text-[10px] leading-snug text-slate-500">Clients will present this name in the TLS handshake; failed handshakes are proxied to it. Use a large redirect-free site (www.microsoft.com, www.cloudflare.com…).</p>
            </div>
            {convertError && (
              <p className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 leading-relaxed text-rose-200">
                Conversion failed: {convertError}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={closeConvert} disabled={converting} className="rounded-xl border border-white/12 px-4 py-2 text-slate-200 hover:bg-white/10 disabled:opacity-50">Cancel</button>
              <button
                type="button"
                onClick={() => void runConvert()}
                disabled={converting || !convertSni.trim()}
                className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 px-4 py-2 font-semibold text-white disabled:cursor-wait disabled:opacity-60"
              >
                <Lock className="h-4 w-4" />
                {converting ? 'Enabling REALITY…' : 'Enable REALITY'}
              </button>
            </div>
          </div>
        )}
      </ModalDialog>

      {/* Test VLESS Config Modal */}
      <ModalDialog
        open={vlessTestOpen}
        onClose={() => setVlessTestOpen(false)}
        title="Test VLESS Config"
        subtitle="Paste the exact link you would import into v2rayNG — this runs a local client-style test from the VPS"
        maxWidthClass="max-w-3xl"
      >
        <div className="space-y-4 text-xs">
          <p className="rounded-lg border border-cyan-400/20 bg-cyan-500/5 px-3 py-2 leading-snug text-cyan-100">
            Plain VLESS links copied from email or docs often contain <code>&amp;amp;</code> or Markdown links — paste the raw link
            and the tool will clean those and report what it changed. The test dials the inbound over loopback and pushes an
            HTTPS request through it, exactly like a client would.
          </p>
          <div>
            <label className="mb-1 block text-slate-300">vless:// link</label>
            <textarea
              value={vlessTestInput}
              onChange={(e) => setVlessTestInput(e.target.value)}
              rows={4}
              spellCheck={false}
              placeholder="vless://571f827d-…@87.107.2.137:24090?type=xhttp&encryption=none&security=none&path=%2Fxhttp-stealth&host=example.com&mode=auto#name"
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono text-[11px] leading-snug text-white outline-none focus:border-cyan-400/40"
            />
          </div>
          <div>
            <label className="mb-1 block text-slate-300">Connectivity check target (advanced)</label>
            <input
              type="text"
              value={vlessTestTarget}
              onChange={(e) => setVlessTestTarget(e.target.value)}
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white outline-none focus:border-cyan-400/40"
            />
            <p className="mt-1 text-[10px] text-slate-500">Public https URL fetched through the tunnel — defaults to api.ipify.org, which also reports the exit IP.</p>
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-[10px] leading-snug text-slate-500">Runs entirely on this VPS. Credentials never leave it.</p>
            <button
              type="button"
              onClick={() => void runVlessConfigTest()}
              disabled={vlessTestRunning || !vlessTestInput.trim()}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-600 px-4 py-2 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {vlessTestRunning ? (
                <span className="inline-flex items-center gap-2"><Activity className="h-4 w-4 animate-spin" />Testing…</span>
              ) : (
                <span className="inline-flex items-center gap-2"><ShieldCheck className="h-4 w-4" />Run local test</span>
              )}
            </button>
          </div>

          {vlessTestError && (
            <p className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-rose-200">
              Test request failed: {vlessTestError}
            </p>
          )}

          {vlessTestResult && (
            <div className="space-y-3">
              <div className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 ${vlessTestResult.ok ? 'border-emerald-400/30 bg-emerald-500/10' : 'border-rose-400/30 bg-rose-500/10'}`}>
                <div className="flex items-center gap-2">
                  {vlessTestResult.ok ? (
                    <CheckCircle2 className="h-5 w-5 text-emerald-300" />
                  ) : (
                    <XCircle className="h-5 w-5 text-rose-300" />
                  )}
                  <div>
                    <div className={`text-sm font-bold ${vlessTestResult.ok ? 'text-emerald-200' : 'text-rose-200'}`}>
                      {vlessTestResult.ok ? 'This link works from this VPS' : 'This link has a problem'}
                    </div>
                    <div className="text-[10px] text-slate-400">Finished in {vlessTestResult.durationMs} ms · checked {new Date(vlessTestResult.checkedAt).toLocaleString()}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={downloadVlessTestResult}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-2.5 py-1.5 text-slate-200 hover:bg-white/10"
                >
                  <Download className="h-3.5 w-3.5" />JSON
                </button>
              </div>

              {vlessTestResult.parsed && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {[
                    ['Transport', vlessTestResult.parsed.transport.toUpperCase()],
                    ['Security', vlessTestResult.parsed.security.toUpperCase()],
                    ['Endpoint', `${vlessTestResult.parsed.endpointHost}:${vlessTestResult.parsed.port}`],
                    ['Path', vlessTestResult.parsed.path],
                    ['Host header', vlessTestResult.parsed.hostHeader || '—'],
                    ['SNI', vlessTestResult.parsed.sni || '—'],
                    ['Mode', vlessTestResult.parsed.mode],
                    ['Client email', vlessTestResult.parsed.clientEmail],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-lg border border-white/10 bg-black/30 p-2">
                      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
                      <div className="mt-0.5 truncate font-mono-tabular text-slate-100" title={value}>{value}</div>
                    </div>
                  ))}
                </div>
              )}

              {vlessTestResult.parsed && vlessTestResult.parsed.normalizations.length > 0 && (
                <div className="rounded-lg border border-amber-400/20 bg-amber-500/5 px-3 py-2">
                  <div className="font-semibold text-amber-200">Cleaned copy artefacts from the pasted text</div>
                  <ul className="mt-1 list-inside list-disc text-amber-100/90">
                    {vlessTestResult.parsed.normalizations.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                </div>
              )}
              {vlessTestResult.parsed && vlessTestResult.parsed.warnings.length > 0 && (
                <div className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2">
                  <div className="font-semibold text-rose-200">Why this may not work</div>
                  <ul className="mt-1 list-inside list-disc text-rose-100/90">
                    {vlessTestResult.parsed.warnings.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-white/10">
                {vlessTestResult.steps.map((step) => (
                  <div key={step.id} className="flex items-start gap-2.5 border-b border-white/8 bg-black/30 px-3 py-2 last:border-0">
                    {step.status === 'ok' && <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />}
                    {step.status === 'fail' && <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />}
                    {step.status === 'skip' && <MinusCircle className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />}
                    {step.status === 'info' && <Info className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-slate-100">{step.label}</span>
                        {step.durationMs > 0 && <span className="text-[10px] text-slate-500">{step.durationMs} ms</span>}
                      </div>
                      <div className="mt-0.5 break-words font-mono text-[11px] leading-snug text-slate-400">{step.detail}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </ModalDialog>

      {/* Add Client Modal */}
      <ModalDialog
        open={addClientInboundId !== null}
        onClose={() => setAddClientInboundId(null)}
        title="Add V2Ray Client"
      >
        <div className="space-y-4 text-xs">
          <div>
            <label className="block text-slate-300 mb-1">Client Email / Identifier</label>
            <input
              type="text"
              value={newClientEmail}
              onChange={(e) => setNewClientEmail(e.target.value)}
              placeholder="ipad-pro@user.io"
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-slate-300 mb-1">Quota Limit (GiB, 0 = Unlimited)</label>
            <input
              type="number"
              min={0}
              value={newClientQuotaGb}
              onChange={(e) => setNewClientQuotaGb(Number(e.target.value))}
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-sm font-mono-tabular text-white"
            />
          </div>
          <button
            type="button"
            onClick={async () => {
              if (!addClientInboundId || !newClientEmail.trim()) return;
              await api.addInboundClient(addClientInboundId, {
                email: newClientEmail.trim(),
                totalBytes: newClientQuotaGb * 1024 * 1024 * 1024,
              });
              setAddClientInboundId(null);
              setNewClientEmail('');
              onNotify('success', 'Added V2Ray client & generated subscription links');
              await reload();
            }}
            className="w-full rounded-xl bg-gradient-to-r from-cyan-500 to-violet-600 py-2.5 text-sm font-semibold text-white"
          >
            Create Client
          </button>
        </div>
      </ModalDialog>

      {/* QR Code & Multi-Format Share Modal */}
      <ModalDialog
        open={shareModalClient !== null}
        onClose={() => setShareModalClient(null)}
        title={`Connect · ${shareModalClient?.client.email ?? ''}`}
        subtitle="Scan with v2rayNG, Shadowrocket, Streisand, Hiddify, Clash Meta / Mihomo, or Sing-box"
        maxWidthClass="max-w-2xl"
      >
        {shareModalClient && (
          <div className="space-y-4 text-xs">
            {shareModalClient.client.links[0] && (
              <div className="flex flex-col sm:flex-row items-center gap-5 rounded-2xl border border-white/10 bg-black/40 p-4">
                <div className="rounded-2xl bg-white p-3 shrink-0">
                  <QRCodeSVG value={shareModalClient.client.links[0].uri} size={156} />
                </div>
                <div className="space-y-2.5 min-w-0 flex-1">
                  <div className="font-semibold text-sm text-white">
                    Universal Subscription Feeds (Auto-Updating + Clean CF IPs)
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        copyText(
                          `${window.location.origin}/sub/${shareModalClient.client.subId}`,
                          'Base64 Subscription URL',
                        )
                      }
                      className="rounded-lg bg-orange-500/20 border border-orange-400/35 px-3 py-1.5 font-medium text-orange-200"
                    >
                      Copy Universal Sub URL
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(
                          `${window.location.origin}/sub/${shareModalClient.client.subId}?format=clash`,
                          'Clash / Mihomo YAML URL',
                        )
                      }
                      className="rounded-lg bg-cyan-500/18 border border-cyan-400/30 px-3 py-1.5 font-medium text-cyan-200"
                    >
                      Copy Clash / Mihomo YAML
                    </button>
                    {shareModalClient.client.links[0].wireguardConf && (
                      <button
                        type="button"
                        onClick={() => {
                          const blob = new Blob(
                            [shareModalClient.client.links[0]!.wireguardConf!],
                            { type: 'text/plain' },
                          );
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `${shareModalClient.client.email}.conf`;
                          a.click();
                          URL.revokeObjectURL(url);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 border border-emerald-400/35 px-3 py-1.5 font-medium text-emerald-200"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download .conf
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-2">
              {shareModalClient.client.links.map((l) => (
                <div
                  key={l.label}
                  className="rounded-xl border border-white/10 bg-black/35 p-3"
                >
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="font-semibold text-orange-300">{l.label}</span>
                    <button
                      type="button"
                      onClick={() => copyText(l.uri, l.label)}
                      className="inline-flex items-center gap-1 text-cyan-300 hover:text-white"
                    >
                      <Copy className="h-3.5 w-3.5" /> Copy URI
                    </button>
                  </div>
                  <code className="block break-all rounded-lg bg-black/60 p-2 text-[11px] text-slate-300">
                    {l.uri}
                  </code>
                </div>
              ))}
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
