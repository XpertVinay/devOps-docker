import { useEffect, useState } from 'react';
import { Hammer, Download, Trash2, RefreshCw, X, Sparkles } from 'lucide-react';
import { apiFetch, formatBytes } from '../lib/api';
import type { ImageItem, UserRole } from '../types';

interface Props {
  role: UserRole;
}

export function ImagesPage({ role }: Props) {
  const [images, setImages] = useState<ImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pullRef, setPullRef] = useState('');
  const [pulling, setPulling] = useState(false);

  // Build Modal State
  const [showBuild, setShowBuild] = useState(false);
  const [buildMode, setBuildMode] = useState<'inline' | 'tar'>('inline');
  const [buildTag, setBuildTag] = useState('my-service:preprod');
  const [dockerfile, setDockerfile] = useState(
    'FROM nginx:alpine\nEXPOSE 80\nHEALTHCHECK --interval=5s --timeout=2s CMD wget -qO- http://127.0.0.1/ || exit 1\n',
  );
  const [tarFile, setTarFile] = useState<File | null>(null);
  const [building, setBuilding] = useState(false);
  const [buildStatus, setBuildStatus] = useState<string | null>(null);
  const [buildMessage, setBuildMessage] = useState<string | null>(null);

  const canMutate = role === 'admin' || role === 'operator';

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ images: ImageItem[] }>('/api/v1/images');
      setImages(res.images);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to list images');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handlePull = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pullRef.trim()) return;
    setPulling(true);
    setError(null);
    try {
      await apiFetch('/api/v1/images/pull', {
        method: 'POST',
        body: JSON.stringify({ imageRef: pullRef.trim() }),
      });
      setPullRef('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pull failed');
    } finally {
      setPulling(false);
    }
  };

  const handleBuild = async (e: React.FormEvent) => {
    e.preventDefault();
    setBuilding(true);
    setBuildStatus('running');
    setBuildMessage(`Building image ${buildTag}...`);
    setError(null);

    try {
      let jobId = '';
      if (buildMode === 'tar') {
        if (!tarFile) throw new Error('Select a .tar build context archive');
        const fd = new FormData();
        fd.append('tag', buildTag);
        fd.append('context', tarFile);
        const res = await apiFetch<{ job: { id: string } }>('/api/v1/images/build', {
          method: 'POST',
          body: fd,
        });
        jobId = res.job.id;
      } else {
        const res = await apiFetch<{ job: { id: string } }>('/api/v1/images/build', {
          method: 'POST',
          body: JSON.stringify({ tag: buildTag, dockerfile }),
        });
        jobId = res.job.id;
      }

      const es = new EventSource(`/api/v1/images/builds/${jobId}/events`, {
        withCredentials: true,
      });
      es.addEventListener('build.done', (ev) => {
        const data = JSON.parse((ev as MessageEvent).data) as {
          status: string;
          message?: string;
          error?: string;
        };
        setBuildStatus(data.status);
        setBuildMessage(
          data.message ||
            (data.status === 'succeeded'
              ? `Image ${buildTag} built successfully.`
              : `Image build failed: ${data.error || 'Unknown error'}`),
        );
        if (data.error) setError(data.error);
        setBuilding(false);
        es.close();
        load();
      });
      es.onerror = () => {
        setBuilding(false);
        es.close();
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Build failed';
      setError(msg);
      setBuilding(false);
      setBuildStatus('failed');
      setBuildMessage(`Image build failed: ${msg}`);
    }
  };

  const removeImage = async (id: string) => {
    try {
      await apiFetch(`/api/v1/images/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove image');
    }
  };

  const pruneImages = async () => {
    try {
      await apiFetch('/api/v1/images/prune', { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Prune failed');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">Images & Builds</h2>
          <p className="text-xs text-slate-400">
            Local Docker images, registry pulls, and Dockerfile image builds
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canMutate && (
            <button
              onClick={() => setShowBuild(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-sky-500 hover:bg-sky-400 px-3 py-1.5 text-xs font-semibold text-slate-950 cursor-pointer"
            >
              <Hammer className="h-3.5 w-3.5" />
              Build Image
            </button>
          )}
          {role === 'admin' && (
            <button
              onClick={pruneImages}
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
        <form onSubmit={handlePull} className="flex gap-2">
          <input
            value={pullRef}
            onChange={(e) => setPullRef(e.target.value)}
            placeholder="Pull image from registry (e.g. nginx:1.27-alpine)"
            className="flex-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={pulling}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 px-4 py-2 text-xs font-medium text-white cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            {pulling ? 'Pulling...' : 'Pull'}
          </button>
        </form>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-800 text-xs uppercase text-slate-400 bg-slate-900/90">
            <tr>
              <th className="px-4 py-3">Repository : Tag</th>
              <th className="px-4 py-3">Image ID</th>
              <th className="px-4 py-3">Size</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Created</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {images.map((img) => (
              <tr key={img.id} className="hover:bg-slate-800/30">
                <td className="px-4 py-3 font-mono text-xs text-white">
                  {img.repoTags.map((t) => (
                    <div key={t}>{t}</div>
                  ))}
                </td>
                <td className="px-4 py-3 font-mono text-xs text-slate-400">{img.shortId}</td>
                <td className="px-4 py-3 text-xs text-slate-300">{formatBytes(img.size)}</td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-flex rounded-full px-2.5 py-0.5 text-xs ${
                      img.inUse
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {img.inUse ? 'In use' : 'Unused'}
                  </span>
                </td>
                <td className="px-4 py-3 text-xs text-slate-400">
                  {new Date(img.created * 1000).toLocaleString()}
                </td>
                <td className="px-4 py-3 text-right">
                  {canMutate && !img.inUse && (
                    <button
                      onClick={() => removeImage(img.id)}
                      className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!loading && images.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                  No Docker images found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showBuild && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-3xl rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold text-white">Build Docker Image</h3>
              <button
                onClick={() => setShowBuild(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleBuild} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Image Tag</label>
                  <input
                    required
                    value={buildTag}
                    onChange={(e) => setBuildTag(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Build Context Mode</label>
                  <div className="flex rounded-lg border border-slate-700 bg-slate-950 p-1 text-xs">
                    <button
                      type="button"
                      onClick={() => setBuildMode('inline')}
                      className={`flex-1 py-1.5 rounded cursor-pointer ${
                        buildMode === 'inline' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400'
                      }`}
                    >
                      Inline Dockerfile
                    </button>
                    <button
                      type="button"
                      onClick={() => setBuildMode('tar')}
                      className={`flex-1 py-1.5 rounded cursor-pointer ${
                        buildMode === 'tar' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400'
                      }`}
                    >
                      Upload .tar Context
                    </button>
                  </div>
                </div>
              </div>

              {buildMode === 'inline' ? (
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Dockerfile</label>
                  <textarea
                    rows={7}
                    value={dockerfile}
                    onChange={(e) => setDockerfile(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Context Archive (.tar)</label>
                  <input
                    type="file"
                    accept=".tar"
                    onChange={(e) => setTarFile(e.target.files?.[0] || null)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-slate-300"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={building}
                className="inline-flex items-center gap-2 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-slate-950 cursor-pointer"
              >
                <Hammer className="h-4 w-4" />
                {building ? 'Building Image...' : 'Start Build'}
              </button>
            </form>

            {buildStatus && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs flex items-center justify-between ${
                  buildStatus === 'succeeded'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : buildStatus === 'failed'
                      ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                      : 'border-sky-500/40 bg-sky-500/10 text-sky-300'
                }`}
              >
                <span>{buildMessage || `Build ${buildStatus}`}</span>
                <span className="font-mono uppercase">{buildStatus}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
