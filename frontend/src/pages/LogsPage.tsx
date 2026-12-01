import { useEffect, useRef, useState } from 'react';
import { Search, Pause, Play, Download, Layers, Box, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { ContainerItem, LogEntry } from '../types';

interface Props {
  initialContainerIds?: string[];
}

const BADGE_COLORS = [
  'text-sky-300 bg-sky-500/15 border-sky-500/30',
  'text-emerald-300 bg-emerald-500/15 border-emerald-500/30',
  'text-violet-300 bg-violet-500/15 border-violet-500/30',
  'text-amber-300 bg-amber-500/15 border-amber-500/30',
  'text-pink-300 bg-pink-500/15 border-pink-500/30',
];

function badgeColorFor(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return BADGE_COLORS[Math.abs(hash) % BADGE_COLORS.length];
}

export function LogsPage({ initialContainerIds = [] }: Props) {
  const [mode, setMode] = useState<'separate' | 'unified'>(
    initialContainerIds.length === 1 ? 'separate' : 'unified',
  );
  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>(initialContainerIds);
  const [streamFilter, setStreamFilter] = useState<'' | 'stdout' | 'stderr' | 'system'>('');
  const [levelFilter, setLevelFilter] = useState<'' | 'info' | 'warn' | 'error'>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [live, setLive] = useState(true);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialContainerIds.length === 1) {
      setMode('separate');
      setSelectedIds(initialContainerIds);
    } else if (initialContainerIds.length > 1) {
      setMode('unified');
      setSelectedIds(initialContainerIds);
    }
  }, [initialContainerIds.join(',')]);

  useEffect(() => {
    apiFetch<{ containers: ContainerItem[] }>('/api/v1/containers')
      .then((r) => setContainers(r.containers))
      .catch(() => {});
  }, []);

  // Load historical or FTS5 search logs
  const loadSearch = async () => {
    const params = new URLSearchParams();
    if (selectedIds.length > 0) params.set('containers', selectedIds.join(','));
    if (streamFilter) params.set('stream', streamFilter);
    if (levelFilter) params.set('level', levelFilter);
    if (searchQuery.trim()) params.set('q', searchQuery.trim());
    params.set('limit', '300');

    const res = await apiFetch<{ logs: LogEntry[] }>(`/api/v1/logs/search?${params.toString()}`);
    setLogs(res.logs);
  };

  useEffect(() => {
    if (!live || searchQuery.trim().length > 0) {
      loadSearch().catch(() => {});
      return;
    }

    setLogs([]);
    const params = new URLSearchParams();
    if (selectedIds.length > 0) params.set('containers', selectedIds.join(','));
    if (streamFilter) params.set('stream', streamFilter);
    if (levelFilter) params.set('level', levelFilter);

    const es = new EventSource(`/api/v1/logs/stream?${params.toString()}`, {
      withCredentials: true,
    });
    es.addEventListener('log', (ev) => {
      const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
      setLogs((prev) => {
        const next = [...prev, entry];
        return next.length > 1000 ? next.slice(-1000) : next;
      });
    });

    return () => {
      es.close();
    };
  }, [live, selectedIds.join(','), streamFilter, levelFilter, searchQuery]);

  useEffect(() => {
    if (live) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs.length, live]);

  const toggleUnifiedContainer = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const exportLogs = () => {
    const blob = new Blob(
      [logs.map((l) => `${l.ts} [${l.containerName}] [${l.stream}] ${l.message}`).join('\n')],
      { type: 'text/plain' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `docker-logs-${new Date().toISOString()}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">Container Logs</h2>
          <p className="text-xs text-slate-400">
            Real-time SSE multiplexed streaming & SQLite FTS5 search across separate or unified containers
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-1 text-xs">
            <button
              onClick={() => {
                setMode('unified');
                setSelectedIds([]);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md cursor-pointer ${
                mode === 'unified' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              Unified Stream
            </button>
            <button
              onClick={() => {
                setMode('separate');
                if (selectedIds.length === 0 && containers[0]) {
                  setSelectedIds([containers[0].id]);
                }
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md cursor-pointer ${
                mode === 'separate' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Box className="h-3.5 w-3.5" />
              Separate Container
            </button>
          </div>

          <button
            onClick={() => setLive((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
              live
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-slate-700 bg-slate-900 text-slate-300'
            }`}
          >
            {live ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            {live ? 'Live SSE' : 'Paused'}
          </button>

          <button
            onClick={() => setLogs([])}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs text-slate-300 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>

          <button
            onClick={exportLogs}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs text-slate-200 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            Export
          </button>
        </div>
      </div>

      {/* Container selector bar */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 space-y-3">
        {mode === 'separate' ? (
          <div className="flex items-center gap-3">
            <span className="text-xs font-medium text-slate-400">Target Container:</span>
            <select
              value={selectedIds[0] || ''}
              onChange={(e) => setSelectedIds(e.target.value ? [e.target.value] : [])}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
            >
              <option value="">Select a container...</option>
              {containers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.names[0] || c.shortId} ({c.state})
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-slate-400 mr-1">
              Unified Scope ({selectedIds.length === 0 ? 'All Containers' : `${selectedIds.length} selected`}):
            </span>
            {containers.map((c) => {
              const active = selectedIds.includes(c.id);
              return (
                <button
                  key={c.id}
                  onClick={() => toggleUnifiedContainer(c.id)}
                  className={`rounded-md border px-2 py-1 text-xs cursor-pointer transition ${
                    active
                      ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-white'
                  }`}
                >
                  {c.names[0] || c.shortId}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="h-4 w-4 text-slate-500 absolute left-3 top-2.5" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Full-text search logs (FTS5)..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 pl-9 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <select
            value={streamFilter}
            onChange={(e) => setStreamFilter(e.target.value as typeof streamFilter)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
          >
            <option value="">All streams</option>
            <option value="stdout">stdout</option>
            <option value="stderr">stderr</option>
            <option value="system">system</option>
          </select>

          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value as typeof levelFilter)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
          >
            <option value="">All levels</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
          </select>
        </div>
      </div>

      {/* Terminal Output */}
      <div className="rounded-xl border border-slate-800 bg-[#070b12] font-mono text-xs h-[58vh] overflow-y-auto p-3 space-y-1">
        {logs.map((entry, idx) => (
          <div
            key={entry.id ?? `${entry.ts}-${idx}`}
            className={`flex items-start gap-2 rounded px-1.5 py-0.5 leading-relaxed ${
              entry.level === 'error'
                ? 'bg-rose-500/10 text-rose-200'
                : entry.stream === 'stderr'
                  ? 'bg-amber-500/5 text-amber-200'
                  : 'text-slate-300 hover:bg-slate-800/40'
            }`}
          >
            <span className="text-slate-500 shrink-0 select-none">
              {entry.ts.replace('T', ' ').replace('Z', '').slice(0, 23)}
            </span>
            {mode === 'unified' && (
              <span
                className={`shrink-0 rounded border px-1.5 text-[11px] ${badgeColorFor(
                  entry.containerName,
                )}`}
              >
                {entry.containerName}
              </span>
            )}
            <span
              className={`shrink-0 w-12 text-[11px] uppercase ${
                entry.stream === 'stderr'
                  ? 'text-amber-400'
                  : entry.stream === 'system'
                    ? 'text-rose-400'
                    : 'text-slate-500'
              }`}
            >
              {entry.stream}
            </span>
            <span className="whitespace-pre-wrap break-all">{entry.message}</span>
          </div>
        ))}
        {logs.length === 0 && (
          <div className="h-full flex items-center justify-center text-slate-500">
            Waiting for log events...
          </div>
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
