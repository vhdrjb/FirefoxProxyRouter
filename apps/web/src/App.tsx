import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  LayoutDashboard,
  Layers,
  Network,
  Database,
  ShieldCheck,
  Globe,
  Terminal,
  Flame,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import type { LiveTelemetryFrame, SwitchEvent } from '@foxrouter/shared';
import { api, countryFlagEmoji, formatBpsToMbps, formatBytes } from './lib/api.js';
import { LoginScreen } from './components/LoginScreen.js';
import { OverviewTab } from './components/OverviewTab.js';
import { AccountChainTab } from './components/AccountChainTab.js';
import { InboundsTab } from './components/InboundsTab.js';
import { MigrationWizardTab } from './components/MigrationWizardTab.js';
import { CloudflareTab } from './components/CloudflareTab.js';
import { LocationsAndLogsTab } from './components/LocationsAndLogsTab.js';
import { StatusPill, type ToastItem, ToastViewport } from './components/Primitives.js';

type NavTab =
  | 'overview'
  | 'accounts'
  | 'inbounds'
  | 'migration'
  | 'cloudflare'
  | 'locations'
  | 'logs';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Command Center', icon: LayoutDashboard },
  { id: 'accounts', label: 'Firefox Account Chain', icon: Layers },
  { id: 'inbounds', label: 'V2Ray Inbounds', icon: Network },
  { id: 'migration', label: '3x-ui DB Migration', icon: Database },
  { id: 'cloudflare', label: 'Cloudflare Shield', icon: ShieldCheck },
  { id: 'locations', label: 'Fastly Locations', icon: Globe },
  { id: 'logs', label: 'Bypass & Live Logs', icon: Terminal },
];

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [username, setUsername] = useState('admin');
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [latestFrame, setLatestFrame] = useState<LiveTelemetryFrame | null>(null);
  const [ringBuffer, setRingBuffer] = useState<LiveTelemetryFrame[]>([]);
  const [recentSwitches, setRecentSwitches] = useState<SwitchEvent[]>([]);
  const [lastSwitchPulseAt, setLastSwitchPulseAt] = useState(0);
  const [nonWebPortMode, setNonWebPortMode] = useState('strict_block');

  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((tone: ToastItem['tone'], message: string) => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, tone, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  // Verify session on mount
  useEffect(() => {
    void api
      .checkSession()
      .then((res) => {
        setAuthenticated(res.authenticated);
        setUsername(res.username);
      })
      .catch(() => {
        setAuthenticated(false);
      })
      .finally(() => {
        setAuthReady(true);
      });
  }, []);

  const refreshSupplementalState = useCallback(async () => {
    try {
      const [accRes, inbRes] = await Promise.all([api.getAccounts(), api.getInbounds()]);
      setRecentSwitches(accRes.switchEvents);
      setNonWebPortMode(inbRes.nonWebPortPolicy.mode);
    } catch {
      // Ignore transient errors
    }
  }, []);

  // Connect SSE live stream + initial snapshot once authenticated
  useEffect(() => {
    if (!authenticated) return;

    void api.getLiveTelemetry().then((res) => {
      setLatestFrame(res.latest);
      setRingBuffer(res.ringBuffer);
    });
    void refreshSupplementalState();

    const evtSource = new EventSource('/api/telemetry/stream', {
      withCredentials: true,
    });

    evtSource.addEventListener('telemetry', (e) => {
      try {
        const frame = JSON.parse((e as MessageEvent<string>).data) as LiveTelemetryFrame;
        setLatestFrame(frame);
        setRingBuffer((prev) => [...prev.slice(-179), frame]);
      } catch {
        // Ignore parse error
      }
    });

    evtSource.addEventListener('switch', (e) => {
      try {
        const sw = JSON.parse((e as MessageEvent<string>).data) as SwitchEvent;
        setRecentSwitches((prev) => [sw, ...prev.slice(0, 49)]);
        setLastSwitchPulseAt(Date.now());
        pushToast(
          'info',
          `Wise-Switch rotated to ${sw.toEmail} (${sw.reason.replace(/_/g, ' ')})`,
        );
      } catch {
        // Ignore parse error
      }
    });

    return () => {
      evtSource.close();
    };
  }, [authenticated, pushToast, refreshSupplementalState]);

  if (!authReady) {
    return (
      <div className="aurora-backdrop min-h-screen flex items-center justify-center text-sm text-slate-400">
        Initializing FoxRouter Control Center...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginScreen
        onLoggedIn={(u) => {
          setUsername(u.username);
          setAuthenticated(true);
        }}
      />
    );
  }

  const poolRem = latestFrame?.poolSummary.totalRemainingBytes ?? 0;
  const poolLim = latestFrame?.poolSummary.totalLimitBytes ?? 0;

  return (
    <div className="aurora-backdrop min-h-screen flex text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-white/8 bg-[#090c14]/90 backdrop-blur-xl z-30">
        <div className="flex items-center gap-3 px-6 py-5 border-b border-white/8">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-orange-500 via-rose-500 to-violet-600 shadow-md shadow-orange-500/25">
            <Flame className="h-5 w-5 text-white" />
          </div>
          <div>
            <div className="text-base font-bold tracking-tight text-white">FoxRouter</div>
            <div className="text-[11px] text-slate-400">Ubuntu VPS Proxy Core</div>
          </div>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`relative w-full flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition ${
                  isActive ? 'text-white' : 'text-slate-400 hover:text-white hover:bg-white/4'
                }`}
              >
                {isActive && (
                  <motion.div
                    layoutId="sidebar-pill"
                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-gradient-to-r from-orange-500/22 via-violet-500/18 to-transparent border border-orange-400/30"
                  />
                )}
                <Icon className={`relative z-10 h-4 w-4 ${isActive ? 'text-orange-400' : ''}`} />
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-white/8">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Signed in as {username}</span>
            <button
              type="button"
              onClick={async () => {
                await api.logout();
                setAuthenticated(false);
              }}
              className="inline-flex items-center gap-1 text-slate-300 hover:text-rose-300"
            >
              <LogOut className="h-3.5 w-3.5" /> Logout
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileMenuOpen(false)}
              className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            />
            <motion.div
              initial={{ x: -260 }}
              animate={{ x: 0 }}
              exit={{ x: -260 }}
              className="relative z-10 w-64 bg-[#0b0f19] border-r border-white/12 p-4 flex flex-col"
            >
              <div className="flex items-center justify-between mb-5">
                <span className="font-bold text-white flex items-center gap-2">
                  <Flame className="h-5 w-5 text-orange-400" /> FoxRouter
                </span>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-slate-400 hover:text-white"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              <div className="space-y-1 flex-1">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setActiveTab(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium ${
                        activeTab === item.id
                          ? 'bg-orange-500/20 text-white border border-orange-400/30'
                          : 'text-slate-400'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        {/* Sticky Live Telemetry Header Bar */}
        <header className="sticky top-0 z-20 border-b border-white/8 bg-[#080a0f]/80 backdrop-blur-xl px-4 sm:px-6 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden rounded-lg border border-white/10 p-2 text-slate-300"
              >
                <Menu className="h-4 w-4" />
              </button>

              <StatusPill
                tone={latestFrame?.cloudflareStealthActive ? 'emerald' : 'amber'}
                pulse={Boolean(latestFrame?.cloudflareStealthActive)}
              >
                {latestFrame?.cloudflareStealthActive
                  ? 'VPS IP Cloaked · Cloudflare Tunnel'
                  : 'Direct VPS Socket'}
              </StatusPill>

              <span className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-0.5 text-xs font-mono-tabular text-slate-200">
                Pool: {formatBytes(poolRem)} / {formatBytes(poolLim)}
              </span>
            </div>

            <div className="flex items-center gap-2.5 text-xs font-mono-tabular">
              <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-black/40 px-3 py-1 text-slate-200">
                <span>{countryFlagEmoji(latestFrame?.exitCountryCode)}</span>
                <span>{latestFrame?.exitCity || 'Amsterdam'}</span>
                <span className="text-slate-500">·</span>
                <span className="text-cyan-300">{latestFrame?.exitIp ?? '185.213.154.72'}</span>
              </span>

              <span className="rounded-lg bg-cyan-500/12 border border-cyan-400/20 px-2.5 py-1 text-cyan-300">
                ↑ {formatBpsToMbps(latestFrame?.upBps ?? 0)}
              </span>
              <span className="rounded-lg bg-orange-500/12 border border-orange-400/20 px-2.5 py-1 text-orange-300">
                ↓ {formatBpsToMbps(latestFrame?.downBps ?? 0)}
              </span>
            </div>
          </div>
        </header>

        {/* Page Body */}
        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18 }}
            >
              {activeTab === 'overview' && (
                <OverviewTab
                  latestFrame={latestFrame}
                  ringBuffer={ringBuffer}
                  recentSwitches={recentSwitches}
                  lastSwitchPulseAt={lastSwitchPulseAt}
                  nonWebPortMode={nonWebPortMode}
                  onNotify={pushToast}
                />
              )}
              {activeTab === 'accounts' && (
                <AccountChainTab
                  onNotify={pushToast}
                  onSwitched={() => {
                    setLastSwitchPulseAt(Date.now());
                    void refreshSupplementalState();
                  }}
                />
              )}
              {activeTab === 'inbounds' && <InboundsTab onNotify={pushToast} />}
              {activeTab === 'migration' && (
                <MigrationWizardTab
                  onNotify={pushToast}
                  onMigrated={() => {
                    void refreshSupplementalState();
                    setActiveTab('inbounds');
                  }}
                />
              )}
              {activeTab === 'cloudflare' && <CloudflareTab onNotify={pushToast} />}
              {activeTab === 'locations' && (
                <LocationsAndLogsTab mode="locations" onNotify={pushToast} />
              )}
              {activeTab === 'logs' && (
                <LocationsAndLogsTab mode="logs" onNotify={pushToast} />
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      <ToastViewport
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}
