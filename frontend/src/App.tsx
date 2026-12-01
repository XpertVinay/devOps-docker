import { useEffect, useState } from 'react';
import {
  Box,
  Layers,
  HardDrive,
  Terminal,
  Rocket,
  AlertTriangle,
  Shield,
  LogOut,
  Container,
  Activity,
} from 'lucide-react';
import { apiFetch } from './lib/api';
import type { AuthUser } from './types';
import { LoginPage } from './pages/LoginPage';
import { ContainersPage } from './pages/ContainersPage';
import { ImagesPage } from './pages/ImagesPage';
import { VolumesPage } from './pages/VolumesPage';
import { LogsPage } from './pages/LogsPage';
import { DeploymentsPage } from './pages/DeploymentsPage';
import { CrashReportsPage } from './pages/CrashReportsPage';
import { SecuritySettingsPage } from './pages/SecuritySettingsPage';

type NavTab =
  | 'deployments'
  | 'containers'
  | 'logs'
  | 'images'
  | 'volumes'
  | 'crashes'
  | 'security';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [tab, setTab] = useState<NavTab>('deployments');
  const [logContainerIds, setLogContainerIds] = useState<string[]>([]);
  const [dockerHealthy, setDockerHealthy] = useState<boolean | null>(null);

  const loadMe = async () => {
    try {
      const res = await apiFetch<{ user: AuthUser }>('/api/v1/auth/me');
      setUser(res.user);
      const health = await apiFetch<{ docker: { connected: boolean } }>('/api/v1/system/health');
      setDockerHealthy(health.docker.connected);
    } catch {
      setUser(null);
    } finally {
      setAuthChecked(true);
    }
  };

  useEffect(() => {
    loadMe();
  }, []);

  const logout = async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-sm text-slate-400">
        Initializing DockerOps Control Plane...
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        onSuccess={(u) => {
          setUser(u);
          loadMe();
        }}
      />
    );
  }

  const navItems: Array<{ id: NavTab; label: string; icon: typeof Box }> = [
    { id: 'deployments', label: 'Deployments & Approvals', icon: Rocket },
    { id: 'containers', label: 'Containers', icon: Box },
    { id: 'logs', label: 'Logs (Unified / Separate)', icon: Terminal },
    { id: 'images', label: 'Images & Builds', icon: Layers },
    { id: 'volumes', label: 'Volumes', icon: HardDrive },
    { id: 'crashes', label: 'Crash Reports', icon: AlertTriangle },
    { id: 'security', label: 'Security & CI/CD Auth', icon: Shield },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex">
      {/* Sidebar */}
      <aside className="w-64 shrink-0 border-r border-slate-800 bg-slate-900/70 flex flex-col">
        <div className="p-4 border-b border-slate-800 flex items-center gap-2.5">
          <div className="h-9 w-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-400">
            <Container className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-semibold text-white">DockerOps</div>
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <Activity
                className={`h-3 w-3 ${
                  dockerHealthy === true
                    ? 'text-emerald-400'
                    : dockerHealthy === false
                      ? 'text-rose-400'
                      : 'text-slate-500'
                }`}
              />
              {dockerHealthy === true
                ? 'Docker Engine Connected'
                : dockerHealthy === false
                  ? 'Docker Unreachable'
                  : 'Checking Engine...'}
            </div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  if (item.id !== 'logs') setLogContainerIds([]);
                  setTab(item.id);
                }}
                className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition cursor-pointer ${
                  active
                    ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                    : 'text-slate-400 hover:text-white hover:bg-slate-800/60 border border-transparent'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-xs font-medium text-white truncate">{user.name}</div>
              <div className="text-[11px] text-slate-400 truncate">{user.email}</div>
            </div>
            <span className="rounded bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-[10px] font-semibold uppercase text-sky-300">
              {user.role}
            </span>
          </div>
          <button
            onClick={logout}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 py-1.5 text-xs text-slate-300 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 p-6 overflow-y-auto">
        {tab === 'deployments' && (
          <DeploymentsPage role={user.role} totpEnabled={user.totpEnabled} />
        )}
        {tab === 'containers' && (
          <ContainersPage
            role={user.role}
            onOpenLogs={(cids) => {
              setLogContainerIds(Array.isArray(cids) ? cids : [cids]);
              setTab('logs');
            }}
          />
        )}
        {tab === 'logs' && <LogsPage initialContainerIds={logContainerIds} />}
        {tab === 'images' && <ImagesPage role={user.role} />}
        {tab === 'volumes' && <VolumesPage role={user.role} />}
        {tab === 'crashes' && <CrashReportsPage />}
        {tab === 'security' && (
          <SecuritySettingsPage currentUser={user} onUserUpdated={loadMe} />
        )}
      </main>
    </div>
  );
}
