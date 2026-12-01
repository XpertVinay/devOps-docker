import { useEffect, useState } from 'react';
import { HardDrive, Plus, Trash2, RefreshCw, Sparkles } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { UserRole, VolumeItem } from '../types';

interface Props {
  role: UserRole;
}

export function VolumesPage({ role }: Props) {
  const [volumes, setVolumes] = useState<VolumeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');

  const canMutate = role === 'admin' || role === 'operator';

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ volumes: VolumeItem[] }>('/api/v1/volumes');
      setVolumes(res.volumes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to list volumes');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const createVolume = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    try {
      await apiFetch('/api/v1/volumes', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim() }),
      });
      setNewName('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create volume failed');
    }
  };

  const removeVolume = async (name: string) => {
    try {
      await apiFetch(`/api/v1/volumes/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const pruneVolumes = async () => {
    try {
      await apiFetch('/api/v1/volumes/prune', { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Prune failed');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">Volumes</h2>
          <p className="text-xs text-slate-400">Persistent Docker volumes and container attachments</p>
        </div>
        <div className="flex items-center gap-2">
          {role === 'admin' && (
            <button
              onClick={pruneVolumes}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-amber-300 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Prune Unused
            </button>
          )}
          <button
            onClick={load}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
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

      {canMutate && (
        <form onSubmit={createVolume} className="flex gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="New volume name (e.g. app_uploads_data)"
            className="flex-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 px-4 py-2 text-xs font-semibold text-slate-950 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            Create Volume
          </button>
        </form>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-800 text-xs uppercase text-slate-400 bg-slate-900/90">
            <tr>
              <th className="px-4 py-3">Volume Name</th>
              <th className="px-4 py-3">Driver</th>
              <th className="px-4 py-3">Attached Containers</th>
              <th className="px-4 py-3">Mountpoint</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {volumes.map((v) => (
              <tr key={v.name} className="hover:bg-slate-800/30">
                <td className="px-4 py-3 font-medium text-white">
                  <div className="flex items-center gap-2">
                    <HardDrive className="h-4 w-4 text-sky-400" />
                    <span className="font-mono text-xs">{v.name}</span>
                  </div>
                </td>
                <td className="px-4 py-3 text-xs text-slate-300">{v.driver}</td>
                <td className="px-4 py-3">
                  {v.attachedContainers.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {v.attachedContainers.map((c) => (
                        <span
                          key={c}
                          className="rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-xs text-emerald-300"
                        >
                          {c}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-xs text-slate-500">Unattached</span>
                  )}
                </td>
                <td className="px-4 py-3 font-mono text-xs text-slate-400 max-w-[280px] truncate">
                  {v.mountpoint}
                </td>
                <td className="px-4 py-3 text-right">
                  {canMutate && v.attachedContainers.length === 0 && (
                    <button
                      onClick={() => removeVolume(v.name)}
                      className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!loading && volumes.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-10 text-center text-slate-500">
                  No Docker volumes found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
