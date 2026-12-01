import { useEffect, useState } from 'react';
import { Key, UserPlus, Shield, Copy, Trash2, Check } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { ApiTokenItem, AuditLogItem, AuthUser, UserRole } from '../types';

interface Props {
  currentUser: AuthUser;
  onUserUpdated: () => void;
}

export function SecuritySettingsPage({ currentUser, onUserUpdated }: Props) {
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [tokens, setTokens] = useState<ApiTokenItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [error, setError] = useState<string | null>(null);

  // TOTP enrollment state
  const [totpQr, setTotpQr] = useState<string | null>(null);
  const [totpSecret, setTotpSecret] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');

  // New Token state
  const [tokenName, setTokenName] = useState('github-actions-prod');
  const [tokenScopeProject, setTokenScopeProject] = useState('');
  const [createdSecret, setCreatedSecret] = useState<{ id: string; secret: string } | null>(null);
  const [copied, setCopied] = useState(false);

  // New User state
  const [newUser, setNewUser] = useState({
    email: '',
    name: '',
    role: 'approver' as UserRole,
    password: '',
  });

  const isAdmin = currentUser.role === 'admin';

  const load = async () => {
    try {
      if (isAdmin) {
        const [uRes, tRes, aRes] = await Promise.all([
          apiFetch<{ users: AuthUser[] }>('/api/v1/users'),
          apiFetch<{ tokens: ApiTokenItem[] }>('/api/v1/tokens'),
          apiFetch<{ logs: AuditLogItem[] }>('/api/v1/audit?limit=100'),
        ]);
        setUsers(uRes.users);
        setTokens(tRes.tokens);
        setAuditLogs(aRes.logs);
      } else if (currentUser.role === 'approver') {
        const aRes = await apiFetch<{ logs: AuditLogItem[] }>('/api/v1/audit?limit=100');
        setAuditLogs(aRes.logs);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load security settings');
    }
  };

  useEffect(() => {
    load();
  }, [currentUser.role]);

  const startTotpSetup = async () => {
    setError(null);
    const res = await apiFetch<{ secretBase32: string; qrDataUrl: string }>(
      '/api/v1/auth/totp/setup',
      { method: 'POST' },
    );
    setTotpQr(res.qrDataUrl);
    setTotpSecret(res.secretBase32);
  };

  const enableTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch('/api/v1/auth/totp/enable', {
        method: 'POST',
        body: JSON.stringify({ code: totpCode }),
      });
      setTotpQr(null);
      setTotpSecret(null);
      setTotpCode('');
      onUserUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'TOTP verification failed');
    }
  };

  const createToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const res = await apiFetch<{ token: { id: string; secret: string } }>('/api/v1/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: tokenName,
        scopes: ['deploy:trigger', 'deploy:read', 'logs:read'],
        projectScope: tokenScopeProject.trim() || null,
      }),
    });
    setCreatedSecret({ id: res.token.id, secret: res.token.secret });
    await load();
  };

  const revokeToken = async (id: string) => {
    await apiFetch(`/api/v1/tokens/${id}`, { method: 'DELETE' });
    await load();
  };

  const createUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch('/api/v1/users', {
        method: 'POST',
        body: JSON.stringify(newUser),
      });
      setNewUser({ email: '', name: '', role: 'approver', password: '' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create user failed');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">Security, RBAC & CI/CD Auth</h2>
        <p className="text-xs text-slate-400">
          Manage 2FA (TOTP), role-based users, HMAC-SHA256 CI/CD API tokens, and immutable audit logs
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {/* Personal TOTP 2FA */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Shield className="h-5 w-5 text-sky-400" />
            <div>
              <h3 className="text-sm font-semibold text-white">Two-Factor Authentication (TOTP)</h3>
              <p className="text-xs text-slate-400">
                Required on sign-in and production approval when enabled
              </p>
            </div>
          </div>
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              currentUser.totpEnabled
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            {currentUser.totpEnabled ? 'Enabled' : 'Not Enabled'}
          </span>
        </div>

        {!currentUser.totpEnabled && !totpQr && (
          <button
            onClick={startTotpSetup}
            className="rounded-lg bg-sky-500 hover:bg-sky-400 px-3.5 py-1.5 text-xs font-semibold text-slate-950 cursor-pointer"
          >
            Enroll Authenticator App
          </button>
        )}

        {totpQr && (
          <form onSubmit={enableTotp} className="flex flex-wrap items-center gap-6 pt-2">
            <img src={totpQr} alt="TOTP QR" className="h-36 w-36 rounded-lg bg-white p-2" />
            <div className="space-y-3 max-w-sm">
              <div className="text-xs text-slate-300">
                Scan the QR code in 1Password / Google Authenticator or enter secret:{' '}
                <code className="text-sky-300">{totpSecret}</code>
              </div>
              <div className="flex gap-2">
                <input
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="6-digit code"
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm font-mono text-white"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-1.5 text-xs font-semibold text-slate-950 cursor-pointer"
                >
                  Verify & Enable
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* CI/CD HMAC Tokens */}
      {isAdmin && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Key className="h-5 w-5 text-amber-400" />
            <div>
              <h3 className="text-sm font-semibold text-white">CI/CD HMAC API Tokens</h3>
              <p className="text-xs text-slate-400">
                Replay-protected HMAC-SHA256 keys for HTTPS and TLS-TCP CI/CD pipelines
              </p>
            </div>
          </div>

          <form onSubmit={createToken} className="flex flex-wrap gap-2">
            <input
              required
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              placeholder="Token name (e.g. github-actions)"
              className="flex-1 min-w-[180px] rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <input
              value={tokenScopeProject}
              onChange={(e) => setTokenScopeProject(e.target.value)}
              placeholder="Project slug scope (blank = all)"
              className="w-56 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-mono text-white"
            />
            <button
              type="submit"
              className="rounded-lg bg-sky-500 hover:bg-sky-400 px-4 py-2 text-xs font-semibold text-slate-950 cursor-pointer"
            >
              Generate CI Key
            </button>
          </form>

          {createdSecret && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-4 space-y-2 text-xs">
              <div className="font-semibold text-emerald-300">
                Save this HMAC secret now — it will not be shown again:
              </div>
              <div className="font-mono text-slate-200">
                Key ID: <strong>{createdSecret.id}</strong>
              </div>
              <div className="flex items-center justify-between gap-2 rounded bg-slate-950 px-3 py-2 font-mono text-emerald-200">
                <span className="truncate">{createdSecret.secret}</span>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(
                      `DLI_API_KEY_ID=${createdSecret.id}\nDLI_API_SECRET=${createdSecret.secret}`,
                    );
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                  className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 shrink-0 cursor-pointer"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy Env'}
                </button>
              </div>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400 uppercase">
                <tr>
                  <th className="py-2">Name / Key ID</th>
                  <th className="py-2">Scopes</th>
                  <th className="py-2">Project Scope</th>
                  <th className="py-2">Last Used</th>
                  <th className="py-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {tokens.map((t) => (
                  <tr key={t.id}>
                    <td className="py-2.5">
                      <div className="font-medium text-white">{t.name}</div>
                      <div className="font-mono text-slate-400">{t.id}</div>
                    </td>
                    <td className="py-2.5 font-mono text-slate-300">{t.scopes.join(', ')}</td>
                    <td className="py-2.5 font-mono text-slate-300">{t.projectScope || '*'}</td>
                    <td className="py-2.5 text-slate-400">{t.lastUsedAt || 'Never'}</td>
                    <td className="py-2.5 text-right">
                      {t.revokedAt ? (
                        <span className="text-rose-400">Revoked</span>
                      ) : (
                        <button
                          onClick={() => revokeToken(t.id)}
                          className="inline-flex items-center gap-1 text-rose-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* RBAC Users */}
      {isAdmin && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
          <div className="flex items-center gap-2">
            <UserPlus className="h-5 w-5 text-emerald-400" />
            <h3 className="text-sm font-semibold text-white">Dashboard RBAC Users</h3>
          </div>

          <form onSubmit={createUser} className="grid grid-cols-1 md:grid-cols-5 gap-2">
            <input
              type="email"
              required
              value={newUser.email}
              onChange={(e) => setNewUser({ ...newUser, email: e.target.value })}
              placeholder="Email"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <input
              required
              value={newUser.name}
              onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
              placeholder="Full Name"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <select
              value={newUser.role}
              onChange={(e) => setNewUser({ ...newUser, role: e.target.value as UserRole })}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="approver">approver</option>
              <option value="operator">operator</option>
              <option value="viewer">viewer</option>
              <option value="admin">admin</option>
            </select>
            <input
              type="password"
              required
              minLength={10}
              value={newUser.password}
              onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
              placeholder="Password (10+ chars)"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="rounded-lg bg-sky-500 hover:bg-sky-400 px-4 py-2 text-xs font-semibold text-slate-950 cursor-pointer"
            >
              Add User
            </button>
          </form>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400 uppercase">
                <tr>
                  <th className="py-2">User</th>
                  <th className="py-2">Role</th>
                  <th className="py-2">2FA</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {users.map((u) => (
                  <tr key={u.id}>
                    <td className="py-2">
                      <div className="text-white font-medium">{u.name}</div>
                      <div className="text-slate-400">{u.email}</div>
                    </td>
                    <td className="py-2 font-mono text-sky-300">{u.role}</td>
                    <td className="py-2 text-slate-300">{u.totpEnabled ? 'TOTP On' : 'Off'}</td>
                    <td className="py-2 text-slate-300">{u.isActive ? 'Active' : 'Disabled'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Immutable Audit Trail */}
      {(isAdmin || currentUser.role === 'approver') && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-3">
          <h3 className="text-sm font-semibold text-white">Immutable Security & Deployment Audit Log</h3>
          <div className="overflow-x-auto max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs font-mono">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2">Timestamp</th>
                  <th className="py-2">Actor</th>
                  <th className="py-2">Action</th>
                  <th className="py-2">Target</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {auditLogs.map((a) => (
                  <tr key={a.id}>
                    <td className="py-1.5 text-slate-400">{a.createdAt}</td>
                    <td className="py-1.5 text-slate-200">{a.actorLabel}</td>
                    <td className="py-1.5 text-sky-300">{a.action}</td>
                    <td className="py-1.5 text-slate-300">{a.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
