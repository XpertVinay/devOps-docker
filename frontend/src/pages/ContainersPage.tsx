import { useEffect, useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  Trash2,
  Terminal,
  RefreshCw,
  Search,
  Eye,
  X,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  Layers,
} from 'lucide-react';
import { apiFetch, formatBytes } from '../lib/api';
import type { ContainerGroup, ContainerItem, UserRole } from '../types';

interface Props {
  role: UserRole;
  onOpenLogs: (containerIds: string | string[]) => void;
}

export function ContainersPage({ role, onOpenLogs }: Props) {
  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [groups, setGroups] = useState<ContainerGroup[]>([]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [viewMode, setViewMode] = useState<'grouped' | 'flat'>('grouped');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<'all' | 'running' | 'exited'>('all');
  const [inspectData, setInspectData] = useState<{
    container: ContainerItem;
    inspect: unknown;
    stats: {
      cpuPercent: number;
      memUsedBytes: number;
      memLimitBytes: number;
      memPercent: number;
      pids: number;
    } | null;
  } | null>(null);

  const canMutate = role === 'admin' || role === 'operator';

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{
        containers: ContainerItem[];
        groups?: ContainerGroup[];
      }>('/api/v1/containers');
      setContainers(res.containers);
      if (res.groups) {
        setGroups(res.groups);
      } else {
        // Fallback grouping if backend didn't provide groups
        const map = new Map<string, ContainerItem[]>();
        for (const c of res.containers) {
          const key = c.projectGroup || 'standalone';
          const list = map.get(key) || [];
          list.push(c);
          map.set(key, list);
        }
        setGroups(
          Array.from(map.entries()).map(([projectGroup, items]) => ({
            projectGroup,
            total: items.length,
            running: items.filter((i) => i.state === 'running').length,
            containers: items,
          })),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to list containers');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const runAction = async (id: string, action: 'start' | 'stop' | 'restart' | 'remove') => {
    try {
      await apiFetch(`/api/v1/containers/${id}/${action}`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    }
  };

  const runGroupAction = async (group: string, action: 'start' | 'stop' | 'restart') => {
    try {
      await apiFetch(`/api/v1/containers/group/${encodeURIComponent(group)}/${action}`, {
        method: 'POST',
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Group action failed');
    }
  };

  const openInspect = async (container: ContainerItem) => {
    setInspectData({ container, inspect: null, stats: null });
    try {
      const [insRes, statsRes] = await Promise.all([
        apiFetch<{ inspect: unknown }>(`/api/v1/containers/${container.id}/inspect`),
        container.state === 'running'
          ? apiFetch<{
              stats: {
                cpuPercent: number;
                memUsedBytes: number;
                memLimitBytes: number;
                memPercent: number;
                pids: number;
              };
            }>(`/api/v1/containers/${container.id}/stats`).catch(() => ({ stats: null }))
          : Promise.resolve({ stats: null }),
      ]);
      setInspectData({ container, inspect: insRes.inspect, stats: statsRes.stats });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect container');
    }
  };

  const matchesFilter = (c: ContainerItem) => {
    if (stateFilter === 'running' && c.state !== 'running') return false;
    if (stateFilter === 'exited' && c.state === 'running') return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.names.some((n) => n.toLowerCase().includes(q)) ||
      c.projectGroup.toLowerCase().includes(q) ||
      c.image.toLowerCase().includes(q) ||
      c.shortId.toLowerCase().includes(q)
    );
  };

  const filteredContainers = containers.filter(matchesFilter);
  const filteredGroups = groups
    .map((g) => {
      const items = g.containers.filter(matchesFilter);
      return {
        ...g,
        containers: items,
        total: items.length,
        running: items.filter((i) => i.state === 'running').length,
      };
    })
    .filter((g) => g.containers.length > 0);

  const renderContainerRow = (c: ContainerItem, indented = false) => {
    const envLabel = c.labels['dli.env'];
    const slotLabel = c.labels['dli.slot'];
    return (
      <tr key={c.id} className="hover:bg-slate-800/30">
        <td className={`px-4 py-3 ${indented ? 'pl-10' : ''}`}>
          <div className="font-medium text-white">{c.names[0] || c.shortId}</div>
          <div className="font-mono text-xs text-slate-500">{c.shortId}</div>
        </td>
        <td className="px-4 py-3 font-mono text-xs text-slate-300 max-w-[240px] truncate">
          {c.image}
        </td>
        <td className="px-4 py-3">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
              c.state === 'running'
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                : 'bg-slate-700/40 text-slate-300 border border-slate-600/40'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                c.state === 'running' ? 'bg-emerald-400' : 'bg-slate-400'
              }`}
            />
            {c.status}
          </span>
        </td>
        <td className="px-4 py-3 font-mono text-xs text-slate-400">
          {(() => {
            const direct = Array.from(
              new Set(
                c.ports
                  .filter((p) => p.PublicPort)
                  .map((p) => `${p.PublicPort}:${p.PrivatePort}`),
              ),
            );
            const proxied = c.proxyRoutes || [];
            if (direct.length > 0 || proxied.length > 0) {
              return (
                <div className="flex flex-wrap items-center gap-1.5">
                  {direct.map((mapping) => (
                    <span key={mapping}>{mapping}</span>
                  ))}
                  {proxied.map((route) => (
                    <a
                      key={`${route.env}-${route.port}`}
                      href={route.url}
                      target="_blank"
                      rel="noreferrer"
                      title={`Caddy ${route.env} reverse proxy`}
                      className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-300 hover:bg-sky-500/20"
                    >
                      {route.port}→{route.targetPort} ({route.env})
                    </a>
                  ))}
                </div>
              );
            }
            const internal = Array.from(
              new Set(c.ports.map((p) => `${p.PrivatePort}/${p.Type || 'tcp'}`)),
            );
            return internal.length > 0 ? internal.join(', ') : '—';
          })()}
        </td>
        <td className="px-4 py-3">
          {envLabel ? (
            <span
              className={`inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ${
                envLabel === 'preprod'
                  ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                  : 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
              }`}
            >
              {envLabel} {slotLabel ? `(${slotLabel})` : ''}
            </span>
          ) : (
            <span className="font-mono text-xs text-slate-400">{c.projectGroup}</span>
          )}
        </td>
        <td className="px-4 py-3 text-right">
          <div className="inline-flex items-center gap-1">
            <button
              title="View Container Logs"
              onClick={() => onOpenLogs(c.id)}
              className="p-1.5 rounded-lg text-sky-400 hover:bg-sky-500/15 cursor-pointer"
            >
              <Terminal className="h-4 w-4" />
            </button>
            <button
              title="Inspect & Stats"
              onClick={() => openInspect(c)}
              className="p-1.5 rounded-lg text-slate-300 hover:bg-slate-700/50 cursor-pointer"
            >
              <Eye className="h-4 w-4" />
            </button>
            {canMutate && (
              <>
                {c.state !== 'running' ? (
                  <button
                    title="Start"
                    onClick={() => runAction(c.id, 'start')}
                    className="p-1.5 rounded-lg text-emerald-400 hover:bg-emerald-500/15 cursor-pointer"
                  >
                    <Play className="h-4 w-4" />
                  </button>
                ) : (
                  <button
                    title="Stop"
                    onClick={() => runAction(c.id, 'stop')}
                    className="p-1.5 rounded-lg text-amber-400 hover:bg-amber-500/15 cursor-pointer"
                  >
                    <Square className="h-4 w-4" />
                  </button>
                )}
                <button
                  title="Restart"
                  onClick={() => runAction(c.id, 'restart')}
                  className="p-1.5 rounded-lg text-slate-300 hover:bg-slate-700/50 cursor-pointer"
                >
                  <RotateCw className="h-4 w-4" />
                </button>
                <button
                  title="Remove"
                  onClick={() => runAction(c.id, 'remove')}
                  className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">Containers</h2>
          <p className="text-xs text-slate-400">
            Grouped automatically by initial project name across Docker Compose, Preprod, and Prod slots
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-1 text-xs">
            <button
              onClick={() => setViewMode('grouped')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md cursor-pointer ${
                viewMode === 'grouped' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              Grouped
            </button>
            <button
              onClick={() => setViewMode('flat')}
              className={`px-2.5 py-1 rounded-md cursor-pointer ${
                viewMode === 'flat' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-white'
              }`}
            >
              Flat
            </button>
          </div>
          <button
            onClick={load}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[240px]">
          <Search className="h-4 w-4 text-slate-500 absolute left-3 top-2.5" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by project group, container name, image, or ID..."
            className="w-full rounded-lg border border-slate-800 bg-slate-900 pl-9 pr-3 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
          />
        </div>
        <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-1 text-xs">
          {(['all', 'running', 'exited'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setStateFilter(tab)}
              className={`px-3 py-1 rounded-md capitalize cursor-pointer ${
                stateFilter === tab ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-white'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      {viewMode === 'grouped' ? (
        <div className="space-y-3">
          {filteredGroups.map((group) => {
            const isCollapsed = Boolean(collapsed[group.projectGroup]);
            return (
              <div
                key={group.projectGroup}
                className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-900/95 px-4 py-2.5 border-b border-slate-800/80">
                  <button
                    onClick={() =>
                      setCollapsed((prev) => ({
                        ...prev,
                        [group.projectGroup]: !prev[group.projectGroup],
                      }))
                    }
                    className="flex items-center gap-2.5 text-left cursor-pointer"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    )}
                    <FolderGit2 className="h-4 w-4 text-sky-400" />
                    <span className="font-semibold text-sm text-white">{group.projectGroup}</span>
                    <span className="rounded-full border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300">
                      {group.running}/{group.total} running
                    </span>
                  </button>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => onOpenLogs(group.containers.map((c) => c.id))}
                      className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-2.5 py-1 text-xs text-sky-300 cursor-pointer"
                    >
                      <Terminal className="h-3.5 w-3.5" />
                      Group Logs
                    </button>
                    {canMutate && (
                      <>
                        <button
                          onClick={() => runGroupAction(group.projectGroup, 'start')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 px-2 py-1 text-xs text-emerald-300 cursor-pointer"
                        >
                          <Play className="h-3 w-3" />
                          Start All
                        </button>
                        <button
                          onClick={() => runGroupAction(group.projectGroup, 'stop')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 px-2 py-1 text-xs text-amber-300 cursor-pointer"
                        >
                          <Square className="h-3 w-3" />
                          Stop All
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {!isCollapsed && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-slate-800/60 text-[11px] uppercase text-slate-500">
                        <tr>
                          <th className="px-4 py-2 pl-10">Container</th>
                          <th className="px-4 py-2">Image</th>
                          <th className="px-4 py-2">State</th>
                          <th className="px-4 py-2">Ports</th>
                          <th className="px-4 py-2">Project / Slot</th>
                          <th className="px-4 py-2 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {group.containers.map((c) => renderContainerRow(c, true))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
          {!loading && filteredGroups.length === 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-10 text-center text-slate-500 text-sm">
              No containers match the current filter.
            </div>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400 bg-slate-900/90">
              <tr>
                <th className="px-4 py-3">Name / ID</th>
                <th className="px-4 py-3">Image</th>
                <th className="px-4 py-3">State</th>
                <th className="px-4 py-3">Ports</th>
                <th className="px-4 py-3">Project / Slot</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredContainers.map((c) => renderContainerRow(c, false))}
              {!loading && filteredContainers.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                    No containers match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {inspectData && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-end">
          <div className="h-full w-full max-w-2xl bg-slate-900 border-l border-slate-800 p-6 overflow-y-auto space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-white">
                  {inspectData.container.names[0] || inspectData.container.shortId}
                </h3>
                <p className="font-mono text-xs text-slate-400">{inspectData.container.id}</p>
              </div>
              <button
                onClick={() => setInspectData(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {inspectData.stats && (
              <div className="grid grid-cols-3 gap-3">
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                  <div className="text-xs text-slate-400">CPU Usage</div>
                  <div className="text-lg font-semibold text-sky-400">
                    {inspectData.stats.cpuPercent}%
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                  <div className="text-xs text-slate-400">Memory</div>
                  <div className="text-lg font-semibold text-emerald-400">
                    {formatBytes(inspectData.stats.memUsedBytes)}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {inspectData.stats.memPercent}% of {formatBytes(inspectData.stats.memLimitBytes)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                  <div className="text-xs text-slate-400">PIDs</div>
                  <div className="text-lg font-semibold text-white">{inspectData.stats.pids}</div>
                </div>
              </div>
            )}

            <div>
              <div className="text-xs font-medium text-slate-400 mb-2">Docker Inspect JSON</div>
              <pre className="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs font-mono text-slate-300 overflow-x-auto max-h-[65vh]">
                {inspectData.inspect ? JSON.stringify(inspectData.inspect, null, 2) : 'Loading...'}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
