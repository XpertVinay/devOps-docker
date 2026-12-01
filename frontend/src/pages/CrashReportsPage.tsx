import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { CrashReportItem } from '../types';

export function CrashReportsPage() {
  const [crashes, setCrashes] = useState<CrashReportItem[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ crashes: CrashReportItem[] }>('/api/v1/crashes');
      setCrashes(res.crashes);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const es = new EventSource('/api/v1/crashes/stream', { withCredentials: true });
    es.addEventListener('crash', (ev) => {
      const report = JSON.parse((ev as MessageEvent).data) as CrashReportItem;
      setCrashes((prev) => [report, ...prev]);
    });
    return () => es.close();
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">Crash Reports</h2>
          <p className="text-xs text-slate-400">
            Automatic capture of OOMKilled events, unhealthy probes, and non-zero container exits
          </p>
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs text-slate-200 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="space-y-3">
        {crashes.map((c) => (
          <div
            key={c.id}
            className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                <span className="font-semibold text-white">{c.containerName}</span>
                {c.oomKilled && (
                  <span className="rounded bg-rose-500/20 px-2 py-0.5 text-xs font-semibold text-rose-300">
                    OOMKilled
                  </span>
                )}
                {c.exitCode !== null && (
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-300">
                    exit {c.exitCode}
                  </span>
                )}
              </div>
              <span className="text-xs text-slate-400">
                {new Date(c.createdAt).toLocaleString()}
              </span>
            </div>
            <div className="text-sm text-rose-200">{c.reason}</div>
            {c.logTail && (
              <pre className="rounded-lg border border-slate-800 bg-black p-3 font-mono text-xs text-slate-300 max-h-48 overflow-y-auto whitespace-pre-wrap">
                {c.logTail}
              </pre>
            )}
          </div>
        ))}
        {!loading && crashes.length === 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-10 text-center text-sm text-slate-500">
            No container crash reports recorded.
          </div>
        )}
      </div>
    </div>
  );
}
