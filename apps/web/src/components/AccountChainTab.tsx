import { useEffect, useState } from 'react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  GripVertical,
  Plus,
  RefreshCw,
  Zap,
  Trash2,
  Eye,
  EyeOff,
  Sliders,
  Download,
  Upload,
  Server,
  Clock,
  ShieldAlert,
} from 'lucide-react';
import type {
  FirefoxAccount,
  NonWebPortPolicy,
  ProxyPool,
  SignInSession,
  WiseSwitchPolicy,
} from '@foxrouter/shared';
import { api, countryFlagEmoji, formatBytes } from '../lib/api.js';
import { GlassCard, ModalDialog, StatusPill } from './Primitives.js';

function maskEmail(email: string, hidden: boolean): string {
  if (!hidden) return email;
  const [user, domain] = email.split('@');
  if (!user || !domain) return '••••@••••';
  return `${user.slice(0, 2)}••••@${domain}`;
}

function SortableAccountCard({
  account,
  index,
  thresholdPct,
  privacyMask,
  onActivate,
  onRefresh,
  onToggleEnable,
  onDelete,
}: {
  account: FirefoxAccount;
  index: number;
  thresholdPct: number;
  privacyMask: boolean;
  onActivate: (id: string) => void;
  onRefresh: (id: string) => void;
  onToggleEnable: (id: string, enabled: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: account.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 30 : 1,
  };

  const pct =
    account.limitBytes > 0
      ? Math.min(100, (account.usedBytes / account.limitBytes) * 100)
      : 0;

  const isActive = account.status === 'active';
  const tone =
    account.status === 'active'
      ? 'emerald'
      : account.status === 'ready'
        ? 'cyan'
        : account.status === 'quota_exhausted'
          ? 'amber'
          : account.status === 'disabled'
            ? 'slate'
            : 'rose';

  const daysUntilReset = account.resetAt
    ? Math.max(0, Math.ceil((new Date(account.resetAt).getTime() - Date.now()) / 86_400_000))
    : null;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`glass-panel rounded-2xl p-4 border transition ${
        isActive
          ? 'border-emerald-400/45 shadow-lg shadow-emerald-500/10'
          : 'border-white/10 hover:border-white/20'
      } ${isDragging ? 'opacity-85 scale-[1.01]' : ''}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            {...attributes}
            {...listeners}
            title="Drag to reorder waterfall priority"
            className="cursor-grab active:cursor-grabbing rounded-lg p-1.5 text-slate-400 hover:bg-white/8 hover:text-white"
          >
            <GripVertical className="h-4 w-4" />
          </button>

          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/8 text-xs font-bold font-mono-tabular text-orange-300">
            #{index + 1}
          </span>

          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-sm text-white truncate">
                {maskEmail(account.email, privacyMask)}
              </span>
              <StatusPill tone={tone} pulse={isActive}>
                {account.status.replace(/_/g, ' ')}
              </StatusPill>
              <span className="rounded bg-white/8 px-2 py-0.5 text-[11px] font-mono-tabular text-slate-300">
                {account.poolId}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-3 text-xs text-slate-400 font-mono-tabular">
              <span>
                {countryFlagEmoji(account.exitCountry)} {account.exitCity || 'Fastly'} (
                {account.exitIp || 'Auto'})
              </span>
              {account.lastLatencyMs !== null && <span>{account.lastLatencyMs}ms</span>}
              {daysUntilReset !== null && <span>Resets in {daysUntilReset}d</span>}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {!isActive && account.enabled && (
            <button
              type="button"
              onClick={() => onActivate(account.id)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/18 border border-emerald-400/30 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/28 transition"
            >
              <Zap className="h-3.5 w-3.5" />
              Activate Now
            </button>
          )}
          <button
            type="button"
            onClick={() => onRefresh(account.id)}
            title="Refresh Mozilla Guardian 50 GiB Quota"
            className="rounded-xl border border-white/10 bg-white/5 p-2 text-slate-300 hover:bg-white/12 hover:text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onToggleEnable(account.id, !account.enabled)}
            className="rounded-xl border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/12 hover:text-white"
          >
            {account.enabled ? 'Pause' : 'Resume'}
          </button>
          <button
            type="button"
            onClick={() => onDelete(account.id)}
            title="Remove Account"
            className="rounded-xl border border-rose-500/20 bg-rose-500/10 p-2 text-rose-300 hover:bg-rose-500/20"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 50 GiB quota bar with the configured proactive threshold marker */}
      <div className="mt-3.5">
        <div className="mb-1 flex items-center justify-between text-xs font-mono-tabular">
          <span className="text-slate-300">
            {formatBytes(account.usedBytes)} / {formatBytes(account.limitBytes)} consumed
          </span>
          <span className={pct >= thresholdPct ? 'text-amber-300 font-semibold' : 'text-slate-400'}>
            {pct.toFixed(1)}% (Switch @ {thresholdPct}%)
          </span>
        </div>
        <div className="relative h-2.5 w-full rounded-full bg-black/50 border border-white/8 overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              pct >= thresholdPct
                ? 'bg-gradient-to-r from-amber-500 to-rose-500'
                : isActive
                  ? 'bg-gradient-to-r from-emerald-400 via-cyan-400 to-violet-500'
                  : 'bg-gradient-to-r from-cyan-500/80 to-blue-500/80'
            }`}
            style={{ width: `${pct}%` }}
          />
          <div
            title={`Wise-Switch Soft Threshold (${thresholdPct}%)`}
            className="absolute top-0 bottom-0 w-0.5 bg-orange-400 shadow-[0_0_6px_#fb923c]"
            style={{ left: `${thresholdPct}%` }}
          />
        </div>
      </div>
    </div>
  );
}

export function AccountChainTab({
  onNotify,
  onSwitched,
}: {
  onNotify: (tone: 'success' | 'warning' | 'info', msg: string) => void;
  onSwitched: () => void;
}) {
  const [accounts, setAccounts] = useState<FirefoxAccount[]>([]);
  const [policy, setPolicy] = useState<WiseSwitchPolicy | null>(null);
  const [nonWebPolicy, setNonWebPolicy] = useState<NonWebPortPolicy | null>(null);
  const [pools, setPools] = useState<ProxyPool[]>([]);
  const [privacyMask, setPrivacyMask] = useState(false);

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addTab, setAddTab] = useState<'interactive' | 'zip' | 'bulk'>('interactive');
  const [poolModalOpen, setPoolModalOpen] = useState(false);

  // Interactive Sign-in state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [activeSession, setActiveSession] = useState<SignInSession | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [resendingCode, setResendingCode] = useState(false);

  // Bulk & Zip state
  const [bulkText, setBulkText] = useState('');
  const [bulkQueue, setBulkQueue] = useState<
    Array<{
      id: string;
      email: string;
      status: string;
      challengeType: string | null;
      signInSessionId: string | null;
      errorText: string | null;
    }>
  >([]);
  const [zipPreview, setZipPreview] = useState<Array<{ email: string; exists: boolean }> | null>(null);
  const [zipFile, setZipFile] = useState<File | null>(null);

  // Pending / in-flight sign-in accounts (visible even after refresh or modal close)
  const [pendingSessions, setPendingSessions] = useState<SignInSession[]>([]);
  const [pendingBusyId, setPendingBusyId] = useState<string | null>(null);
  const [resendBusyId, setResendBusyId] = useState<string | null>(null);

  // New Pool state
  const [newPoolName, setNewPoolName] = useState('Germany Pinned Pool');
  const [newPoolPort, setNewPoolPort] = useState(10811);
  const [newPoolCountry, setNewPoolCountry] = useState('DE');

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const reloadAll = async () => {
    const [accRes, inbRes, poolRes, bulkRes] = await Promise.all([
      api.getAccounts(),
      api.getInbounds(),
      api.getPools(),
      api.getBulkQueue().catch(() => ({ queue: [] })),
    ]);
    setAccounts(accRes.accounts);
    setPolicy(accRes.policy);
    setNonWebPolicy(inbRes.nonWebPortPolicy);
    setPools(poolRes.pools);
    setBulkQueue(bulkRes.queue);
  };

  const reloadPending = async () => {
    try {
      const [res, bulkRes] = await Promise.all([
        api.getPendingAccounts(),
        api.getBulkQueue().catch(() => null),
      ]);
      setPendingSessions(res.sessions);
      // Keep the FULL queue (the bulk modal lists every row); the pending card filters it.
      if (bulkRes) setBulkQueue(bulkRes.queue);
    } catch {
      // Ignore transient network poll error
    }
  };

  useEffect(() => {
    void reloadAll();
    void reloadPending();
  }, []);

  // Keep pending (awaiting OTP / CAPTCHA / TOTP / failed) accounts visible at all times,
  // even when the Add Account modal is closed or the browser was refreshed.
  useEffect(() => {
    const timer = setInterval(() => void reloadPending(), 4000);
    return () => clearInterval(timer);
  }, []);

  // Poll active interactive sign-in session while Go foxrouter-core is negotiating Fastly PoW/CAPTCHA/FxA
  useEffect(() => {
    if (!activeSession || activeSession.state !== 'starting') return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const s = await api.getSignInSession(activeSession.sessionId);
        if (cancelled) return;
        setActiveSession(s);
        if (s.state === 'completed') {
          onNotify('success', `Added Firefox account ${s.email}`);
          setAddModalOpen(false);
          setActiveSession(null);
          setLoginEmail('');
          setLoginPassword('');
          setOtpCode('');
          await reloadAll();
          await reloadPending();
        } else {
          await reloadPending();
        }
      } catch {
        // Ignore transient network poll error
      }
    }, 650);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeSession?.sessionId, activeSession?.state]);

  /** Re-attaches the Add Accounts modal to any pending session (works after refresh). */
  const handleOpenPendingSession = async (session: SignInSession) => {
    setPendingBusyId(session.sessionId);
    try {
      const fresh = await api.getSignInSession(session.sessionId);
      setActiveSession(fresh);
      setOtpCode('');
      setAddTab('interactive');
      setAddModalOpen(true);
    } catch {
      onNotify('warning', 'That sign-in session expired. Cancel it and add the account again.');
    } finally {
      setPendingBusyId(null);
    }
  };

  const handleCancelPendingSession = async (session: SignInSession) => {
    setPendingBusyId(session.sessionId);
    try {
      await api.cancelSignIn(session.sessionId);
      if (activeSession?.sessionId === session.sessionId) {
        setActiveSession(null);
        setOtpCode('');
      }
      onNotify('info', `Dismissed pending sign-in for ${session.email}`);
    } finally {
      setPendingBusyId(null);
      await reloadPending();
    }
  };

  const handleResendPendingCode = async (session: SignInSession) => {
    setResendBusyId(session.sessionId);
    try {
      const updated = await api.resendSignInCode(session.sessionId);
      if (activeSession?.sessionId === updated.sessionId) {
        setActiveSession(updated);
      }
      onNotify('info', updated.promptMessage || `Requested a fresh code for ${updated.email}`);
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Could not resend verification code');
    } finally {
      setResendBusyId(null);
      await reloadPending();
    }
  };

  const handleDismissBulkItem = async (id: string) => {
    await api.cancelBulkQueueItem(id).catch(() => {});
    await reloadPending();
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = accounts.findIndex((a) => a.id === active.id);
    const newIndex = accounts.findIndex((a) => a.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;

    const reordered = arrayMove(accounts, oldIndex, newIndex);
    setAccounts(reordered);
    await api.reorderAccounts(reordered.map((a) => a.id));
    onNotify('info', 'Updated Firefox Account Waterfall priority order');
  };

  const handleActivateNow = async (id: string) => {
    const res = await api.activateAccountNow(id);
    onSwitched();
    onNotify(
      'success',
      `Zero-drop hot-swap to ${res.switchEvent.toEmail} completed in ${res.switchEvent.switchDurationMs}ms`,
    );
    await reloadAll();
  };

  const handleSaveWisePolicy = async (next: WiseSwitchPolicy) => {
    setPolicy(next);
    await api.updateWisePolicy(next);
    onNotify('success', `Saved Wise-Switching policy (${next.strategy} @ ${next.thresholdPercent}%)`);
    await reloadAll();
  };

  const handleSaveNonWebPolicy = async (next: NonWebPortPolicy) => {
    setNonWebPolicy(next);
    await api.saveNonWebPortPolicy(next);
    onNotify('success', `Updated Xray Non-Web Port policy -> ${next.mode}`);
  };

  const handleInteractiveStart = async () => {
    try {
      setOtpCode('');
      const s = await api.startSignIn(loginEmail.trim(), loginPassword);
      setActiveSession(s);
      if (s.state === 'completed') {
        onNotify('success', `Added Firefox account ${s.email}`);
        setAddModalOpen(false);
        setActiveSession(null);
        setLoginEmail('');
        setLoginPassword('');
        await reloadAll();
      }
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Sign-in failed');
    }
  };

  const handleVerifyOtp = async () => {
    if (!activeSession || !otpCode.trim()) return;
    try {
      const answer = otpCode.trim();
      setOtpCode('');
      const s = await api.verifySignIn(activeSession.sessionId, answer);
      setActiveSession(s);
      if (s.state === 'completed') {
        onNotify('success', `Verified & linked ${s.email}`);
        setAddModalOpen(false);
        setActiveSession(null);
        setLoginEmail('');
        setLoginPassword('');
        await reloadAll();
      }
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Verification failed');
    }
  };

  const handleCancelInteractive = async () => {
    if (activeSession) {
      await api.cancelSignIn(activeSession.sessionId).catch(() => {});
    }
    setActiveSession(null);
    setOtpCode('');
  };

  const handleResendOtp = async () => {
    if (!activeSession || resendingCode) return;
    setResendingCode(true);
    try {
      const updated = await api.resendSignInCode(activeSession.sessionId);
      setActiveSession(updated);
      onNotify('info', updated.promptMessage || `Requested a fresh code for ${updated.email}`);
    } catch (err) {
      onNotify('warning', err instanceof Error ? err.message : 'Could not resend verification code');
    } finally {
      setResendingCode(false);
    }
  };

  const handleResumeBulkChallenge = async (sessionId: string) => {
    try {
      const s = await api.getSignInSession(sessionId);
      setActiveSession(s);
      setOtpCode('');
      setAddTab('interactive');
    } catch {
      onNotify('warning', 'Challenge session expired; re-submit account.');
    }
  };

  const handleZipSelect = async (file: File) => {
    setZipFile(file);
    const inspected = await api.inspectBackupZip(file);
    setZipPreview(inspected.accounts);
  };

  const handleZipImport = async () => {
    if (!zipFile) return;
    const res = await api.importBackupZip(zipFile);
    onNotify('success', `Imported ${res.added} new & ${res.updated} existing Firefox account(s)`);
    setAddModalOpen(false);
    setZipFile(null);
    setZipPreview(null);
    await reloadAll();
  };

  const handleBulkSubmit = async () => {
    const entries = bulkText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const sep = line.includes(':') ? ':' : ',';
        const [email, ...rest] = line.split(sep);
        return { email: (email ?? '').trim(), password: rest.join(sep).trim() };
      })
      .filter((e) => e.email && e.password);

    if (entries.length === 0) return;
    const res = await api.submitBulkAccounts(entries);
    setBulkQueue(res.queue);
    const completed = res.queue.filter((q) => q.status === 'completed').length;
    const challenge = res.queue.filter((q) => q.status === 'needs_challenge').length;
    onNotify(
      'success',
      `Bulk processed: ${completed} active immediately, ${challenge} awaiting CAPTCHA / OTP verification`,
    );
    setBulkText('');
    if (challenge === 0) {
      setAddModalOpen(false);
    }
    await reloadAll();
  };

  const handleExportZip = async () => {
    const token = api.getToken();
    const res = await fetch('/api/accounts/backup/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
    });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'foxrouter-accounts-backup.zip';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* Multi-Port Isolated SOCKS5 Pools Bar */}
      <GlassCard>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-cyan-400" />
            <h3 className="text-sm font-semibold text-white">
              Loopback-Isolated SOCKS5 / HTTP Pools (Zero Host Route Hijack)
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setPoolModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/30 bg-cyan-500/12 px-3 py-1.5 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/22"
          >
            <Plus className="h-3.5 w-3.5" />
            New Loopback Port Pool
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {pools.map((p) => (
            <div
              key={p.id}
              className="rounded-xl border border-white/10 bg-black/35 p-3.5 flex items-center justify-between gap-3"
            >
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-white">{p.name}</span>
                  {p.isDefault && <StatusPill tone="violet">Default</StatusPill>}
                </div>
                <div className="mt-1 text-xs font-mono-tabular text-cyan-300">
                  127.0.0.1:{p.listenPort} · {p.transport.toUpperCase()} ·{' '}
                  {p.countryPin ? `${countryFlagEmoji(p.countryPin)} ${p.countryPin}` : 'Auto Exit'}
                </div>
              </div>
              {!p.isDefault && (
                <button
                  type="button"
                  onClick={async () => {
                    await api.deletePool(p.id);
                    await reloadAll();
                    onNotify('info', `Removed secondary pool ${p.name}`);
                  }}
                  className="text-rose-400 hover:text-rose-300 p-1.5"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      </GlassCard>

      {/* Pending & Verifying Accounts — always visible, survives modal close & page refresh */}
      {(pendingSessions.length > 0 ||
        bulkQueue.some((q) => q.status === 'queued' || q.status === 'needs_challenge' || q.status === 'failed')) && (
        <GlassCard>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-semibold text-white">
                Pending &amp; Verifying Accounts (
                {pendingSessions.length +
                  bulkQueue.filter(
                    (q) => q.status === 'queued' || q.status === 'needs_challenge' || q.status === 'failed',
                  ).length}
                )
              </h3>
            </div>
            <p className="text-xs text-slate-400">
              Awaiting OTP, CAPTCHA, TOTP or queued — resume or dismiss any time
            </p>
          </div>

          <div className="space-y-2">
            {pendingSessions.map((session) => {
              const stateLabel: Record<string, string> = {
                starting: 'Connecting to Mozilla…',
                email_code: 'Awaiting 6-digit email code',
                totp: 'Awaiting Authenticator (TOTP)',
                unblock_code: 'Awaiting unblock code',
                captcha: 'Awaiting image CAPTCHA',
                failed: 'Sign-in failed',
              };
              const tone =
                session.state === 'failed' ? 'rose' : session.state === 'starting' ? 'cyan' : 'amber';
              const needsAnswer =
                session.state === 'email_code' ||
                session.state === 'totp' ||
                session.state === 'unblock_code' ||
                session.state === 'captcha';
              return (
                <div
                  key={session.sessionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/35 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ShieldAlert
                      className={`h-4 w-4 shrink-0 ${
                        session.state === 'failed' ? 'text-rose-400' : 'text-amber-400'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-white">
                        {maskEmail(session.email, privacyMask)}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        <StatusPill tone={tone}>
                          {stateLabel[session.state] ?? session.state}
                        </StatusPill>
                        {(session.errorMessage || session.promptMessage) && (
                          <span className="truncate text-[11px] text-slate-400">
                            {session.errorMessage || session.promptMessage}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {(session.state === 'email_code' || session.state === 'unblock_code') && (
                      <button
                        type="button"
                        disabled={resendBusyId === session.sessionId}
                        onClick={() => void handleResendPendingCode(session)}
                        className="rounded-lg border border-white/12 bg-white/6 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/12 disabled:opacity-50"
                      >
                        {resendBusyId === session.sessionId ? 'Sending…' : 'Resend Code'}
                      </button>
                    )}
                    {needsAnswer && (
                      <button
                        type="button"
                        disabled={pendingBusyId === session.sessionId}
                        onClick={() => void handleOpenPendingSession(session)}
                        className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                      >
                        Enter OTP / Verify
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pendingBusyId === session.sessionId}
                      onClick={() => void handleCancelPendingSession(session)}
                      className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })}

            {bulkQueue
              .filter((q) => q.status === 'queued' || q.status === 'needs_challenge' || q.status === 'failed')
              .map((q) => (
                <div
                  key={q.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/35 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Clock className="h-4 w-4 shrink-0 text-cyan-400" />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-white">{q.email}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        <StatusPill
                          tone={
                            q.status === 'failed' ? 'rose' : q.status === 'queued' ? 'cyan' : 'amber'
                          }
                        >
                          {q.status === 'needs_challenge'
                            ? `Requires ${q.challengeType === 'captcha' ? 'Image CAPTCHA' : (q.challengeType ?? 'OTP')}`
                            : q.status === 'queued'
                              ? 'Queued in bulk worker'
                              : 'Bulk sign-in failed'}
                        </StatusPill>
                        {q.errorText && (
                          <span className="truncate text-[11px] text-slate-400">{q.errorText}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {q.status === 'needs_challenge' && q.signInSessionId && (
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .getSignInSession(q.signInSessionId!)
                            .then((s) => {
                              setActiveSession(s);
                              setOtpCode('');
                              setAddTab('interactive');
                              setAddModalOpen(true);
                            })
                            .catch(() => onNotify('warning', 'Challenge session expired; re-submit account.'))
                        }
                        className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                      >
                        Solve Challenge
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDismissBulkItem(q.id)}
                      className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
          </div>
        </GlassCard>
      )}

      {/* Main Split: Drag-and-Drop Waterfall Chain + Wise-Switching / Non-Web Port Policy */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="xl:col-span-2 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-white">
                Firefox Account Chain ({accounts.length} Accounts ·{' '}
                {accounts.length * 50} GiB Pool)
              </h2>
              <p className="text-xs text-slate-400">
                Drag cards to reorder priority or click Activate Now for instant zero-drop UpdateToken switch
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPrivacyMask(!privacyMask)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-3 py-2 text-xs text-slate-300 hover:text-white"
              >
                {privacyMask ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                {privacyMask ? 'Show Emails' : 'Blur Emails'}
              </button>
              <button
                type="button"
                onClick={() => void handleExportZip()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-3 py-2 text-xs text-slate-300 hover:text-white"
              >
                <Download className="h-3.5 w-3.5" />
                Backup .zip
              </button>
              <button
                type="button"
                onClick={() => setAddModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 px-3.5 py-2 text-xs font-semibold text-white shadow-lg shadow-orange-500/20 hover:brightness-110"
              >
                <Plus className="h-4 w-4" />
                Add Accounts
              </button>
            </div>
          </div>

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={(e) => void handleDragEnd(e)}
          >
            <SortableContext
              items={accounts.map((a) => a.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="space-y-3">
                {accounts.map((acc, idx) => (
                  <SortableAccountCard
                    key={acc.id}
                    account={acc}
                    index={idx}
                    thresholdPct={policy?.thresholdPercent ?? 100}
                    privacyMask={privacyMask}
                    onActivate={(id) => void handleActivateNow(id)}
                    onRefresh={(id) =>
                      void api.refreshAccountQuota(id).then(() => {
                        onNotify('info', 'Refreshed Mozilla Guardian quota');
                        return reloadAll();
                      })
                    }
                    onToggleEnable={(id, en) =>
                      void api.patchAccount(id, { enabled: en }).then(() => reloadAll())
                    }
                    onDelete={(id) =>
                      void api.deleteAccount(id).then(() => {
                        onNotify('info', 'Removed Firefox account');
                        return reloadAll();
                      })
                    }
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </div>

        {/* Policy Studio Column */}
        <div className="space-y-5">
          {policy && (
            <GlassCard>
              <div className="mb-4 flex items-center gap-2">
                <Sliders className="h-4 w-4 text-orange-400" />
                <h3 className="text-sm font-semibold text-white">Wise-Switching Policy</h3>
              </div>

              <div className="space-y-4 text-xs">
                <div>
                  <div className="flex justify-between text-slate-300 mb-1.5">
                    <span>Soft Quota Switch Threshold (proactive strategies only)</span>
                    <span className="font-mono-tabular font-bold text-orange-300">
                      {policy.thresholdPercent}% ({((50 * policy.thresholdPercent) / 100).toFixed(1)}{' '}
                      GiB)
                    </span>
                  </div>
                  <input
                    type="range"
                    min={60}
                    max={100}
                    value={policy.thresholdPercent}
                    onChange={(e) =>
                      setPolicy({ ...policy, thresholdPercent: Number(e.target.value) })
                    }
                    onMouseUp={() => void handleSaveWisePolicy(policy)}
                    onTouchEnd={() => void handleSaveWisePolicy(policy)}
                    className="w-full accent-orange-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-300 mb-1.5">Rotation Strategy</label>
                  <div className="space-y-2">
                    {[
                      {
                        id: 'capacity_only',
                        title: 'Capacity Exhausted Only',
                        desc: 'Keep using the active account until its quota reaches 100%, then switch to the next account.',
                      },
                      {
                        id: 'waterfall',
                        title: 'Priority Waterfall (#1 → #2 → #3)',
                        desc: 'Follows your drag-and-drop card sequence strictly.',
                      },
                      {
                        id: 'earliest_reset',
                        title: 'Earliest Monthly Reset First',
                        desc: 'Burns accounts whose Mozilla billing reset arrives soonest.',
                      },
                      {
                        id: 'balanced',
                        title: `Balanced Slice (${policy.balancedRotationGb} GiB turns)`,
                        desc: 'Smooths traffic across all healthy accounts.',
                      },
                    ].map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() =>
                          void handleSaveWisePolicy({
                            ...policy,
                            strategy: st.id as WiseSwitchPolicy['strategy'],
                          })
                        }
                        className={`w-full text-left rounded-xl border p-3 transition ${
                          policy.strategy === st.id
                            ? 'border-orange-400/50 bg-orange-500/12'
                            : 'border-white/10 bg-black/30 hover:border-white/20'
                        }`}
                      >
                        <div className="font-semibold text-white">{st.title}</div>
                        <div className="mt-0.5 text-[11px] text-slate-400">{st.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </GlassCard>
          )}

          {nonWebPolicy && (
            <GlassCard>
              <h3 className="text-sm font-semibold text-white mb-1">
                Non-Web Destination Port Policy
              </h3>
              <p className="text-xs text-slate-400 mb-3">
                Mozilla Fastly proxies TCP <code className="text-cyan-300">80,443,8080,8443</code>{' '}
                &amp; QUIC/WebRTC UDP. Choose how Xray handles other ports (SSH, SMTP, custom games):
              </p>

              <div className="space-y-2 text-xs">
                {[
                  {
                    mode: 'strict_block',
                    title: 'Strict Block (Zero VPS IP Leak)',
                    desc: 'Drops non-Mozilla ports so your Ubuntu VPS IP never leaks.',
                  },
                  {
                    mode: 'direct_vps',
                    title: 'Direct VPS Fallback',
                    desc: 'Routes SSH/SMTP/custom ports directly via Ubuntu NIC.',
                  },
                  {
                    mode: 'warp_fallback',
                    title: 'WARP / Secondary SOCKS5 Fallback',
                    desc: 'Forwards non-web ports through local WARP / secondary proxy.',
                  },
                ].map((opt) => (
                  <button
                    key={opt.mode}
                    type="button"
                    onClick={() =>
                      void handleSaveNonWebPolicy({
                        ...nonWebPolicy,
                        mode: opt.mode as NonWebPortPolicy['mode'],
                      })
                    }
                    className={`w-full text-left rounded-xl border p-3 transition ${
                      nonWebPolicy.mode === opt.mode
                        ? 'border-violet-400/55 bg-violet-500/14'
                        : 'border-white/10 bg-black/30 hover:border-white/20'
                    }`}
                  >
                    <div className="font-semibold text-white">{opt.title}</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">{opt.desc}</div>
                  </button>
                ))}
              </div>
            </GlassCard>
          )}
        </div>
      </div>

      {/* Unified Add Accounts Modal (Interactive OTP + .zip Backup + Bulk Paste) */}
      <ModalDialog
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        title="Onboard Mozilla Firefox VPN Accounts"
        subtitle="Each account adds +50 GiB/month to your zero-drop Wise-Switch pool"
      >
        <div className="mb-4 flex rounded-xl border border-white/10 bg-black/40 p-1 text-xs">
          {[
            { id: 'interactive', label: 'Interactive Sign-In (OTP)' },
            { id: 'zip', label: '.zip Backup Import' },
            { id: 'bulk', label: 'Bulk email:password' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setAddTab(t.id as typeof addTab)}
              className={`flex-1 rounded-lg py-2 font-medium transition ${
                addTab === t.id
                  ? 'bg-gradient-to-r from-orange-500 to-violet-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {addTab === 'interactive' && (
          <div className="space-y-4 text-xs">
            {!activeSession || activeSession.state === 'failed' ? (
              <>
                <div>
                  <label className="block text-slate-300 mb-1">Firefox Account Email</label>
                  <input
                    type="email"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="account@example.com"
                    className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2.5 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">Password</label>
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleInteractiveStart();
                    }}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2.5 text-sm text-white"
                  />
                </div>
                {activeSession?.errorMessage && (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/12 p-3 text-rose-200">
                    {activeSession.errorMessage}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => void handleInteractiveStart()}
                  className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white"
                >
                  Authenticate with Mozilla FxA
                </button>
              </>
            ) : activeSession.state === 'starting' ? (
              <div className="space-y-4 py-4 text-center">
                <RefreshCw className="mx-auto h-7 w-7 animate-spin text-orange-400" />
                <div className="text-sm font-medium text-white">{activeSession.email}</div>
                <div className="text-slate-300">
                  {activeSession.promptMessage || 'Negotiating Mozilla Fastly challenge & FxA session...'}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCancelInteractive()}
                  className="rounded-xl border border-white/15 bg-white/5 px-4 py-1.5 text-xs text-slate-300 hover:bg-white/10"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="text-base font-semibold text-white">{activeSession.email}</div>

                <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-3 text-amber-200">
                  {activeSession.state === 'captcha'
                    ? 'Type the characters in the image.'
                    : activeSession.promptMessage || 'Enter verification code'}
                </div>

                {activeSession.errorMessage && (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/12 p-3 text-rose-200">
                    {activeSession.errorMessage}
                  </div>
                )}

                {activeSession.captchaImageUrl && (
                  <div className="flex justify-center rounded-xl border border-white/15 bg-white p-3">
                    <img
                      src={activeSession.captchaImageUrl}
                      alt="Mozilla Fastly CAPTCHA challenge"
                      className="max-h-28 w-auto object-contain select-none"
                    />
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-slate-300">
                      {activeSession.state === 'captcha'
                        ? 'Characters in the image'
                        : activeSession.state === 'totp'
                          ? '6-digit Authenticator (TOTP) code'
                          : activeSession.state === 'unblock_code'
                            ? 'Unblock code from email'
                            : '6-digit verification code'}
                    </label>
                    {(activeSession.state === 'email_code' || activeSession.state === 'unblock_code') && (
                      <button
                        type="button"
                        disabled={resendingCode}
                        onClick={() => void handleResendOtp()}
                        className="text-xs font-medium text-cyan-300 hover:text-cyan-200 disabled:opacity-50"
                      >
                        {resendingCode ? 'Sending...' : 'Resend Code'}
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    autoFocus
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleVerifyOtp();
                    }}
                    placeholder={
                      activeSession.state === 'captcha'
                        ? 'e.g. 8PHSC'
                        : '6-digit code (e.g. 123456)'
                    }
                    className="w-full rounded-xl border border-white/20 bg-black/40 px-3.5 py-2.5 text-center font-mono-tabular text-lg tracking-widest text-white focus:border-violet-400 focus:outline-none"
                  />
                </div>

                <div className="flex items-center justify-end gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleCancelInteractive()}
                    className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-sm font-medium text-slate-300 hover:bg-white/10"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={!otpCode.trim()}
                    onClick={() => void handleVerifyOtp()}
                    className="rounded-xl bg-violet-500 hover:bg-violet-400 disabled:opacity-40 px-5 py-2 text-sm font-semibold text-white"
                  >
                    Continue
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {addTab === 'zip' && (
          <div className="space-y-4 text-xs">
            <label className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-white/15 bg-black/30 p-6 cursor-pointer hover:border-orange-400/50 transition">
              <Upload className="h-7 w-7 text-orange-400 mb-2" />
              <span className="text-sm font-medium text-white">
                {zipFile ? zipFile.name : 'Drop Arman / FoxRouter .zip Backup Archive'}
              </span>
              <span className="mt-1 text-slate-400">
                Imports pre-authenticated OAuth tokens directly (bypasses datacenter CAPTCHAs)
              </span>
              <input
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleZipSelect(f);
                }}
              />
            </label>

            {zipPreview && (
              <div className="rounded-xl border border-white/10 bg-black/40 p-3 space-y-1.5">
                <div className="font-semibold text-slate-200">
                  Discovered {zipPreview.length} account(s) in archive:
                </div>
                {zipPreview.map((item) => (
                  <div key={item.email} className="flex justify-between text-slate-300">
                    <span>{item.email}</span>
                    <span className="text-emerald-300">
                      {item.exists ? 'Updates token' : 'New +50 GiB'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <button
              type="button"
              disabled={!zipFile}
              onClick={() => void handleZipImport()}
              className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
            >
              Import .zip Accounts
            </button>
          </div>
        )}

        {addTab === 'bulk' && (
          <div className="space-y-4 text-xs">
            <p className="text-slate-400">
              Paste one <code className="text-orange-300">email:password</code> per line. Passwords
              are encrypted with AES-256-GCM at rest. If Mozilla requests a CAPTCHA or Email OTP,
              click <span className="text-amber-300 font-medium">Solve Challenge</span> below.
            </p>
            <textarea
              rows={5}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              placeholder={'fox01@domain.com:StrongPass1!\nfox02@domain.com:StrongPass2!'}
              className="w-full rounded-xl border border-white/12 bg-black/40 p-3 font-mono-tabular text-xs text-white"
            />
            <button
              type="button"
              onClick={() => void handleBulkSubmit()}
              className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-violet-600 py-2.5 text-sm font-semibold text-white"
            >
              Start Encrypted Bulk Onboarding
            </button>

            {bulkQueue.some((q) => q.status === 'needs_challenge' || q.status === 'failed') && (
              <div className="space-y-2 rounded-xl border border-white/12 bg-black/40 p-3">
                <div className="font-semibold text-slate-200">
                  Pending Challenges / Recent Queue Status
                </div>
                {bulkQueue
                  .filter((q) => q.status === 'needs_challenge' || q.status === 'failed')
                  .map((q) => (
                    <div
                      key={q.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/8 bg-black/30 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-white">{q.email}</div>
                        <div className="text-[11px] text-amber-300">
                          {q.status === 'needs_challenge'
                            ? `Requires ${q.challengeType === 'captcha' ? 'Image CAPTCHA' : (q.challengeType ?? 'OTP')}`
                            : (q.errorText ?? 'Failed')}
                        </div>
                      </div>
                      {q.status === 'needs_challenge' && q.signInSessionId && (
                        <button
                          type="button"
                          onClick={() => void handleResumeBulkChallenge(q.signInSessionId!)}
                          className="shrink-0 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                        >
                          Solve Challenge
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </ModalDialog>

      {/* Create New Loopback Port Pool Modal */}
      <ModalDialog
        open={poolModalOpen}
        onClose={() => setPoolModalOpen(false)}
        title="Create Country-Pinned Loopback SOCKS5 Pool"
        subtitle="Binds strictly to 127.0.0.1 so host Ubuntu routing is never touched"
      >
        <div className="space-y-4 text-xs">
          <div>
            <label className="block text-slate-300 mb-1">Pool Name</label>
            <input
              type="text"
              value={newPoolName}
              onChange={(e) => setNewPoolName(e.target.value)}
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-sm text-white"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-300 mb-1">Loopback Port (10811–10899)</label>
              <input
                type="number"
                min={10811}
                max={10899}
                value={newPoolPort}
                onChange={(e) => setNewPoolPort(Number(e.target.value))}
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-sm font-mono-tabular text-white"
              />
            </div>
            <div>
              <label className="block text-slate-300 mb-1">Country Pin (ISO Code)</label>
              <input
                type="text"
                value={newPoolCountry}
                onChange={(e) => setNewPoolCountry(e.target.value.toUpperCase())}
                placeholder="DE, NL, SE, US..."
                className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2 text-sm font-mono-tabular text-white"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={async () => {
              await api.createPool({
                name: newPoolName,
                listenPort: newPoolPort,
                countryPin: newPoolCountry,
                transport: 'h2',
              });
              setPoolModalOpen(false);
              onNotify('success', `Started loopback SOCKS5 pool on 127.0.0.1:${newPoolPort}`);
              await reloadAll();
            }}
            className="w-full rounded-xl bg-gradient-to-r from-cyan-500 to-violet-600 py-2.5 text-sm font-semibold text-white"
          >
            Create Isolated Pool &amp; Sync Xray Outbounds
          </button>
        </div>
      </ModalDialog>
    </div>
  );
}
