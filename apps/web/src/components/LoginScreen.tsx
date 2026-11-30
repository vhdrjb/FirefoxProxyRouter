import { type FormEvent, useState } from 'react';
import { motion } from 'framer-motion';
import { ShieldCheck, Flame, Lock, ArrowRight } from 'lucide-react';
import { api } from '../lib/api.js';

export function LoginScreen({
  onLoggedIn,
}: {
  onLoggedIn: (user: { username: string; mustChangePassword: boolean }) => void;
}) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await api.login(username.trim(), password);
      onLoggedIn({
        username: res.username,
        mustChangePassword: res.mustChangePassword,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="aurora-backdrop min-h-screen flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, y: 18 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.45, ease: 'easeOut' }}
        className="w-full max-w-md glass-panel rounded-3xl p-8 border border-white/12"
      >
        <div className="flex items-center gap-3.5 mb-6">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-orange-500 via-rose-500 to-violet-600 shadow-lg shadow-orange-500/25">
            <Flame className="h-6 w-6 text-white" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-white">FoxRouter Aurora</h1>
            <p className="text-xs text-slate-400">
              Firefox VPN Wise-Switch · 3x-ui · Cloudflare Stealth
            </p>
          </div>
        </div>

        <div className="mb-6 rounded-xl border border-cyan-500/20 bg-cyan-500/8 px-3.5 py-2.5 text-xs text-cyan-200 flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 shrink-0 text-cyan-400" />
          <span>
            100% TUN-Free Loopback Engine · Host VPS Routing &amp; Incoming Ports Protected
          </span>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Administrator Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoComplete="username"
              className="w-full rounded-xl border border-white/12 bg-black/40 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-orange-400 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Password
            </label>
            <div className="relative">
              <Lock className="absolute left-3.5 top-3 h-4 w-4 text-slate-500" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                placeholder="Enter panel password..."
                autoComplete="current-password"
                className="w-full rounded-xl border border-white/12 bg-black/40 pl-10 pr-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-orange-400 focus:outline-none"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-orange-500 via-amber-500 to-violet-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-orange-500/20 hover:brightness-110 disabled:opacity-50 transition"
          >
            <span>{loading ? 'Signing in...' : 'Unlock Control Center'}</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </form>
      </motion.div>
    </div>
  );
}
