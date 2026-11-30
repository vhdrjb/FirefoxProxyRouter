import { useEffect, useState } from 'react';
import {
  Database,
  Upload,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  ArrowRight,
} from 'lucide-react';
import type { MigrationMode, ProxyPool, XuiMigrationPreview } from '@foxrouter/shared';
import { api, formatBytes } from '../lib/api.js';
import { GlassCard, StatusPill } from './Primitives.js';

export function MigrationWizardTab({
  onNotify,
  onMigrated,
}: {
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
  onMigrated: () => void;
}) {
  const [preview, setPreview] = useState<XuiMigrationPreview | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [mode, setMode] = useState<MigrationMode>('merge');
  const [targetPoolId, setTargetPoolId] = useState('pool-default');
  const [preserveSubPath, setPreserveSubPath] = useState(true);
  const [autoWrapCf, setAutoWrapCf] = useState(false);
  const [pools, setPools] = useState<ProxyPool[]>([]);
  const [scanning, setScanning] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [completedSummary, setCompletedSummary] = useState<{
    migrationRunId: string;
    inboundsImported: number;
    clientsImported: number;
    preservedTrafficBytes: number;
    preservedSubscriptionPath: string;
    backupSnapshotPath: string;
  } | null>(null);

  useEffect(() => {
    void api.getPools().then((r) => setPools(r.pools));
  }, []);

  const handleFileUpload = async (file: File) => {
    setScanning(true);
    setCompletedSummary(null);
    try {
      const res = await api.previewMigrationDb(file);
      setPreview(res);
      setSelectedIds(res.inbounds.map((i) => i.sourceId));
      onNotify(
        'info',
        `Scanned ${file.name} (3x-ui ${res.detectedSchemaVersion}): ${res.totalInbounds} inbounds & ${res.totalClients} clients found`,
      );
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Failed to parse x-ui.db');
    } finally {
      setScanning(false);
    }
  };

  const handleExecute = async () => {
    if (!preview || selectedIds.length === 0) return;
    setExecuting(true);
    try {
      const res = await api.executeMigration({
        previewId: preview.previewId,
        mode,
        selectedInboundSourceIds: selectedIds,
        targetPoolId,
        preserveSubscriptionPath: preserveSubPath,
        autoWrapCompatibleInCloudflareTunnel: autoWrapCf,
      });
      setCompletedSummary(res.result);
      setPreview(null);
      onNotify(
        'success',
        `Migrated ${res.result.inboundsImported} inbounds & ${res.result.clientsImported} clients with zero client config changes!`,
      );
      onMigrated();
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Migration failed');
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">
            Zero-Reconfig 3x-ui SQLite (<code className="text-orange-300">x-ui.db</code>) Migration Wizard
          </h2>
          <p className="text-xs text-slate-400">
            Upload <code className="text-slate-300">/etc/x-ui/x-ui.db</code> (v2.x or v3.x) from any existing VPS — preserves every UUID, REALITY keypair, subId, traffic counter &amp; expiry date while rewiring egress to Firefox!
          </p>
        </div>
      </div>

      {/* Step 1: Upload Dropzone */}
      <GlassCard>
        <label className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-white/15 bg-black/30 p-8 cursor-pointer hover:border-orange-400/55 transition text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-orange-500/15 border border-orange-400/30">
            <Upload className="h-6 w-6 text-orange-400" />
          </div>
          <div className="text-sm font-semibold text-white">
            {scanning
              ? 'Scanning SQLite tables in read-only sandbox...'
              : 'Drop your existing 3x-ui x-ui.db SQLite file here or click to browse'}
          </div>
          <p className="mt-1 text-xs text-slate-400 max-w-lg">
            Inspected safely with <code className="text-cyan-300">readonly: true</code> before any changes are made. Automatic rollback snapshot is saved prior to cutover.
          </p>
          <input
            type="file"
            accept=".db,.sqlite,.sqlite3,application/octet-stream"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFileUpload(f);
            }}
          />
        </label>
      </GlassCard>

      {/* Step 2: Pre-Flight Readiness Report */}
      {preview && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
            <GlassCard>
              <div className="text-xs text-slate-400">Detected Schema</div>
              <div className="mt-1 text-xl font-bold text-white font-mono-tabular">
                3x-ui {preview.detectedSchemaVersion.toUpperCase()}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                {formatBytes(preview.fileSizeBytes)} SQLite
              </div>
            </GlassCard>
            <GlassCard>
              <div className="text-xs text-slate-400">Discovered Users</div>
              <div className="mt-1 text-xl font-bold text-cyan-300 font-mono-tabular">
                {preview.totalClients} Clients
              </div>
              <div className="mt-1 text-xs text-slate-400">
                Across {preview.totalInbounds} Inbounds
              </div>
            </GlassCard>
            <GlassCard>
              <div className="text-xs text-slate-400">Preserved Traffic</div>
              <div className="mt-1 text-xl font-bold text-orange-300 font-mono-tabular">
                {formatBytes(preview.totalPreservedTrafficBytes)}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                SubPath: {preview.subscriptionConfig.subPath}
              </div>
            </GlassCard>
            <GlassCard>
              <div className="text-xs text-slate-400">CF Tunnel Ready</div>
              <div className="mt-1 text-xl font-bold text-emerald-300 font-mono-tabular">
                {preview.tunnelCompatibleCount} / {preview.totalInbounds}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                WS / XHTTP / HTTPUpgrade / gRPC
              </div>
            </GlassCard>
          </div>

          {preview.warnings.length > 0 && (
            <GlassCard className="border-amber-400/25 bg-amber-500/5">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-300 mb-2">
                <AlertTriangle className="h-4 w-4" />
                Pre-Flight Cutover Notes
              </div>
              <ul className="space-y-1 text-xs text-amber-100/90 list-disc pl-5">
                {preview.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </GlassCard>
          )}

          <GlassCard>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <Database className="h-4 w-4 text-cyan-400" />
                Select Inbounds to Import ({selectedIds.length} selected)
              </h3>
            </div>

            <div className="space-y-2.5">
              {preview.inbounds.map((inb) => {
                const checked = selectedIds.includes(inb.sourceId);
                return (
                  <label
                    key={inb.sourceId}
                    className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5 cursor-pointer transition ${
                      checked
                        ? 'border-orange-400/45 bg-orange-500/8'
                        : 'border-white/10 bg-black/30'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedIds(
                            e.target.checked
                              ? [...selectedIds, inb.sourceId]
                              : selectedIds.filter((id) => id !== inb.sourceId),
                          )
                        }
                        className="h-4 w-4 accent-orange-500"
                      />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-white">{inb.remark}</span>
                          <span className="rounded bg-white/10 px-2 py-0.5 text-[11px] font-mono-tabular uppercase text-orange-300">
                            {inb.protocol} · {inb.transport} · :{inb.port}
                          </span>
                          <StatusPill
                            tone={
                              inb.tunnelCompatibility === 'tunnel_compatible'
                                ? 'emerald'
                                : 'amber'
                            }
                          >
                            {inb.tunnelCompatibility === 'tunnel_compatible'
                              ? 'Cloudflare Tunnel Ready'
                              : 'Direct / DNS-Only'}
                          </StatusPill>
                        </div>
                        <div className="mt-1 text-xs text-slate-400">
                          {inb.preserveKeysSummary} · {inb.tunnelCompatibilityReason}
                        </div>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>

            <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3 border-t border-white/10 pt-4 text-xs">
              <div>
                <label className="block text-slate-300 mb-1">Migration Mode</label>
                <select
                  value={mode}
                  onChange={(e) => setMode(e.target.value as MigrationMode)}
                  className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
                >
                  <option value="merge">Smart Merge (Keep current + add imported)</option>
                  <option value="mirror">1:1 Clean Mirror (Replace all inbounds)</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-300 mb-1">Target Firefox Exit Pool</label>
                <select
                  value={targetPoolId}
                  onChange={(e) => setTargetPoolId(e.target.value)}
                  className="w-full rounded-xl border border-white/12 bg-black/70 px-3 py-2 text-white"
                >
                  {pools.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} (127.0.0.1:{p.listenPort})
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col justify-center gap-2">
                <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preserveSubPath}
                    onChange={(e) => setPreserveSubPath(e.target.checked)}
                    className="accent-orange-500"
                  />
                  Preserve legacy SubPath ({preview.subscriptionConfig.subPath})
                </label>
                <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoWrapCf}
                    onChange={(e) => setAutoWrapCf(e.target.checked)}
                    className="accent-emerald-500"
                  />
                  Auto-wrap compatible inbounds in CF Tunnel
                </label>
              </div>
            </div>

            <button
              type="button"
              disabled={executing || selectedIds.length === 0}
              onClick={() => void handleExecute()}
              className="mt-5 w-full flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-orange-500 via-amber-500 to-violet-600 py-3 text-sm font-semibold text-white shadow-lg shadow-orange-500/20 disabled:opacity-40"
            >
              <span>
                {executing
                  ? 'Executing Transactional Cutover...'
                  : 'Execute Zero-Reconfig Import & Wire to Firefox Chain'}
              </span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </GlassCard>
        </div>
      )}

      {/* Step 3: Post-Cutover Verification Summary */}
      {completedSummary && (
        <GlassCard className="border-emerald-400/40 bg-emerald-500/8">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="h-6 w-6 text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-2 text-xs">
              <h3 className="text-base font-bold text-white">
                Zero-Reconfig Migration Complete ({completedSummary.migrationRunId})
              </h3>
              <p className="text-emerald-200">
                Imported <strong>{completedSummary.inboundsImported} inbounds</strong> &amp;{' '}
                <strong>{completedSummary.clientsImported} clients</strong> (
                {formatBytes(completedSummary.preservedTrafficBytes)} historical traffic preserved)
                and rewired Xray egress to <code className="text-white">firefox-pool-default (127.0.0.1:10810)</code>.
              </p>
              <div className="rounded-xl bg-black/40 border border-white/10 p-3 font-mono-tabular text-slate-300 space-y-1">
                <div>Preserved Subscription Path: {completedSummary.preservedSubscriptionPath}</div>
                <div>Rollback Snapshot Saved: {completedSummary.backupSnapshotPath}</div>
              </div>
              <div className="flex items-center gap-2 text-cyan-200 pt-1">
                <ShieldCheck className="h-4 w-4 text-cyan-400" />
                <span>
                  Point your domain DNS / Cloudflare Tunnel to this Ubuntu server — existing client apps connect immediately without updating configs!
                </span>
              </div>
            </div>
          </div>
        </GlassCard>
      )}
    </div>
  );
}
