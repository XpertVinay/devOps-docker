import { useState } from 'react';
import { Container, Lock, ShieldCheck, KeyRound } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { AuthUser } from '../types';

interface Props {
  onSuccess: (user: AuthUser) => void;
}

export function LoginPage({ onSuccess }: Props) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (challengeToken) {
        const res = await apiFetch<{ user: AuthUser }>('/api/v1/auth/login/totp', {
          method: 'POST',
          body: JSON.stringify({ challengeToken, code: totpCode }),
        });
        onSuccess(res.user);
      } else {
        const res = await apiFetch<{
          requiresTotp: boolean;
          challengeToken?: string;
          user?: AuthUser;
        }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
        if (res.requiresTotp && res.challengeToken) {
          setChallengeToken(res.challengeToken);
        } else if (res.user) {
          onSuccess(res.user);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-11 w-11 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-400">
            <Container className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">DockerOps Control Plane</h1>
            <p className="text-xs text-slate-400">Logs, Containers & Zero-Downtime Approvals</p>
          </div>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {error}
          </div>
        )}

        <form onSubmit={handleLogin} className="space-y-4">
          {!challengeToken ? (
            <>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="admin@infra.local"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">Password</label>
                <div className="relative">
                  <Lock className="h-4 w-4 text-slate-500 absolute left-3 top-3" />
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 pl-9 pr-3 py-2.5 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>
            </>
          ) : (
            <div>
              <div className="flex items-center gap-2 text-sky-300 text-sm mb-3">
                <KeyRound className="h-4 w-4" />
                <span>Enter your 6-digit authenticator code</span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                autoFocus
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                placeholder="123456"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-4 py-3 text-center font-mono text-lg tracking-widest text-white focus:border-sky-500 focus:outline-none"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-slate-950 transition cursor-pointer"
          >
            <ShieldCheck className="h-4 w-4" />
            {loading ? 'Authenticating...' : challengeToken ? 'Verify 2FA Code' : 'Sign In'}
          </button>

          {challengeToken && (
            <button
              type="button"
              onClick={() => {
                setChallengeToken(null);
                setTotpCode('');
                setError(null);
              }}
              className="w-full text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              Back to password login
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
