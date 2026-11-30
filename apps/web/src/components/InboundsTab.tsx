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
} from 'lucide-react';
import type { ProxyPool, StreamSecurity, StreamTransport, V2RayProtocol } from '@foxrouter/shared';
import {
  api,
  type EnrichedV2RayClient,
  type EnrichedV2RayInbound,
  formatBytes,
} from '../lib/api.js';
import { GlassCard, ModalDialog, StatusPill } from './Primitives.js';

const PRESETS = [
  {
    name: 'Cloudflare Tunnel Stealth · VLESS + XHTTP',
    remark: 'CF-Tunnel-VLESS-XHTTP',
    port: 24090,
    protocol: 'vless' as V2RayProtocol,
    transport: 'xhttp' as StreamTransport,
    security: 'none' as StreamSecurity,
    path: '/xhttp-stealth',
    cloudflareExposure: 'tunnel' as const,
  },
  {
    name: 'Cloudflare Tunnel · VLESS + WebSocket',
    remark: 'CF-Tunnel-VLESS-WS',
    port: 24091,
    protocol: 'vless' as V2RayProtocol,
    transport: 'ws' as StreamTransport,
    security: 'none' as StreamSecurity,
    path: '/ws-edge',
    cloudflareExposure: 'tunnel' as const,
  },
  {
    name: 'Direct Stealth · VLESS + TCP + REALITY',
    remark: 'Direct-VLESS-REALITY',
    port: 8443,
    protocol: 'vless' as V2RayProtocol,
    transport: 'tcp' as StreamTransport,
    security: 'reality' as StreamSecurity,
    path: '/',
    cloudflareExposure: 'off' as const,
  },
  {
    name: 'QUIC Turbo · Hysteria2',
    remark: 'UDP-Hysteria2',
    port: 9443,
    protocol: 'hysteria' as V2RayProtocol,
    transport: 'quic' as StreamTransport,
    security: 'tls' as StreamSecurity,
    path: '/',
    cloudflareExposure: 'off' as const,
  },
  {
    name: 'Userspace Tunnel · AmneziaWG',
    remark: 'UDP-AmneziaWG',
    port: 51820,
    protocol: 'amneziawg' as V2RayProtocol,
    transport: 'raw' as StreamTransport,
    security: 'none' as StreamSecurity,
    path: '/',
    cloudflareExposure: 'off' as const,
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
  const [remark, setRemark] = useState('CF-Tunnel-VLESS-XHTTP');
  const [port, setPort] = useState(24090);
  const [protocol, setProtocol] = useState<V2RayProtocol>('vless');
  const [transport, setTransport] = useState<StreamTransport>('xhttp');
  const [security, setSecurity] = useState<StreamSecurity>('none');
  const [pathVal, setPathVal] = useState('/xhttp-stealth');
  const [sni, setSni] = useState('www.microsoft.com');
  const [cfExposure, setCfExposure] = useState<'off' | 'tunnel' | 'cdn'>('tunnel');
  const [cfHostname, setCfHostname] = useState('vless.foxrouter-stealth.net');
  const [targetPoolId, setTargetPoolId] = useState('pool-default');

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

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setRemark(p.remark);
    setPort(p.port);
    setProtocol(p.protocol);
    setTransport(p.transport);
    setSecurity(p.security);
    setPathVal(p.path);
    setCfExposure(p.cloudflareExposure);
  };

  const handleCreateInbound = async () => {
    await api.createInbound({
      remark,
      port,
      protocol,
      transport,
      security,
      path: pathVal,
      sni,
      realityPublicKey: security === 'reality' ? 'mX9_GeneratedRealityPublicKey_2026' : '',
      realityShortId: security === 'reality' ? 'a1b2c3d4' : '',
      cloudflareExposure: cfExposure,
      cloudflareHostname: cfExposure !== 'off' ? cfHostname : '',
      targetPoolId,
      clients: [
        {
          email: `user-${Date.now().toString().slice(-4)}@foxrouter.io`,
          flow: security === 'reality' ? 'xtls-rprx-vision' : '',
        },
      ],
    });
    setCreateOpen(false);
    onNotify('success', `Created ${protocol.toUpperCase()} inbound "${remark}" & synced Xray`);
    await reload();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">
            3x-ui Multi-Protocol V2Ray Inbounds ({inbounds.length})
          </h2>
          <p className="text-xs text-slate-400">
            Supports VLESS, VMess, Trojan, Shadowsocks-2022, Hysteria2, TUIC v5, WireGuard, AmneziaWG &amp; MTProto — all wired to Firefox Exit Pools
          </p>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-orange-500/20 hover:brightness-110"
        >
          <Plus className="h-4 w-4" />
          New V2Ray Inbound
        </button>
      </div>

      <div className="space-y-4">
        {inbounds.map((inb) => {
          const isExpanded = Boolean(expandedIds[inb.id]);
          const isCf = inb.cloudflareExposure === 'tunnel' || inb.cloudflareExposure === 'cdn';

          return (
            <GlassCard key={inb.id} className="p-0 overflow-hidden">
              <div className="p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-lg bg-orange-500/18 border border-orange-400/30 px-2.5 py-0.5 text-xs font-bold uppercase text-orange-300">
                      {inb.protocol}
                    </span>
                    <h3 className="text-base font-semibold text-white">{inb.remark}</h3>
                    <StatusPill tone={isCf ? 'emerald' : 'cyan'} pulse={inb.enable}>
                      {isCf
                        ? `CF ${inb.cloudflareExposure.toUpperCase()} · ${inb.cloudflareHostname}:443 TLS`
                        : `${inb.listen}:${inb.port} (${inb.security.toUpperCase()})`}
                    </StatusPill>
                    <span className="rounded bg-white/8 px-2 py-0.5 text-[11px] font-mono-tabular text-slate-300">
                      {inb.transport.toUpperCase()} → {inb.targetPoolId}
                    </span>
                  </div>
                  <div className="mt-1.5 text-xs text-slate-400 font-mono-tabular">
                    {isCf && (
                      <span className="text-emerald-300 mr-3">
                        Internal Loopback: 127.0.0.1:{inb.port} (Zero Open Public Port)
                      </span>
                    )}
                    <span>Clients: {inb.clients.length}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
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
                  'wireguard',
                  'amneziawg',
                  'mtproto',
                ].map((pr) => (
                  <option key={pr} value={pr}>
                    {pr.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Local Listen Port</label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3 py-2 font-mono-tabular text-white"
              />
            </div>
          </div>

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
                <option value="none">None (For CF Tunnel)</option>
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
            <div>
              <label className="block text-slate-300 mb-1">Cloudflare IP Cloaking</label>
              <select
                value={cfExposure}
                onChange={(e) => setCfExposure(e.target.value as typeof cfExposure)}
                className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
              >
                <option value="tunnel">Cloudflare Tunnel (Zero Open Port)</option>
                <option value="cdn">Cloudflare Orange-Cloud CDN (:443)</option>
                <option value="off">Direct VPS IP / DNS-Only</option>
              </select>
            </div>
          </div>

          {cfExposure !== 'off' && (
            <div>
              <label className="block text-slate-300 mb-1">
                Public Cloudflare Subdomain (Rewritten to Outer TLS :443)
              </label>
              <input
                type="text"
                value={cfHostname}
                onChange={(e) => setCfHostname(e.target.value)}
                className="w-full rounded-xl border border-emerald-400/30 bg-emerald-500/8 px-3 py-2 font-mono-tabular text-emerald-200"
              />
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleCreateInbound()}
            className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white"
          >
            Provision Inbound &amp; Wire to Firefox Account Chain
          </button>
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
