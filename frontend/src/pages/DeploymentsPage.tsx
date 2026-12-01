import { useEffect, useState } from 'react';
import {
  Rocket,
  CheckCircle2,
  XCircle,
  RotateCcw,
  ExternalLink,
  RefreshCw,
  Activity,
  ShieldAlert,
  Sparkles,
  FileCode2,
  ShieldCheck,
  AlertTriangle,
  Copy,
  Check,
  X,
} from 'lucide-react';
import { apiFetch, formatBytes } from '../lib/api';
import type {
  BuildPathVerificationResult,
  DeploymentItem,
  ProjectItem,
  UserRole,
} from '../types';

interface Props {
  role: UserRole;
  totpEnabled: boolean;
}

const STATUS_BADGES: Record<string, string> = {
  queued: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
  preprod_starting: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  validating: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
  awaiting_approval: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  promoting: 'bg-sky-500/20 text-sky-200 border-sky-400/50',
  deployed: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  rolled_back: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
  rejected: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  failed: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
};

export function DeploymentsPage({ role, totpEnabled }: Props) {
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [deployments, setDeployments] = useState<DeploymentItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [approvingId, setApprovingId] = useState<string | null>(null);

  const defaultTriggerValues = (proj?: ProjectItem) => {
    if (!proj) {
      return {
        projectSlug: '',
        imageRef: 'nginx:alpine',
        buildContextPath: '',
        buildFromWorkspace: false,
      };
    }
    return {
      projectSlug: proj.slug,
      imageRef: proj.buildContext
        ? `${proj.slug}:preprod`
        : proj.defaultImage || `${proj.slug}:latest`,
      buildContextPath: proj.buildContext || '',
      buildFromWorkspace: Boolean(proj.buildContext),
    };
  };

  // Trigger Deploy Modal
  const [showTrigger, setShowTrigger] = useState(false);
  const [triggerForm, setTriggerForm] = useState({
    projectSlug: '',
    imageRef: 'nginx:alpine',
    buildContextPath: '',
    gitSha: '',
    smokeCmd: '',
    buildFromWorkspace: true,
  });
  const [verifyingPath, setVerifyingPath] = useState(false);
  const [pathVerifyError, setPathVerifyError] = useState<string | null>(null);
  const [pathVerification, setPathVerification] = useState<BuildPathVerificationResult | null>(null);
  const [enforceChecksum, setEnforceChecksum] = useState(true);
  const [copiedHashKey, setCopiedHashKey] = useState<string | null>(null);

  const selectedProject = projects.find((p) => p.slug === triggerForm.projectSlug);
  const hasBuildSource = Boolean(triggerForm.buildContextPath.trim() || selectedProject?.buildContext);

  // Live SSE Event Drawer
  const [selectedDepId, setSelectedDepId] = useState<string | null>(null);
  const [streamEvents, setStreamEvents] = useState<
    Array<{ id: number; eventType: string; payload: unknown }>
  >([]);

  const canApprove = role === 'admin' || role === 'approver';
  const canTrigger = role === 'admin' || role === 'operator';

  const load = async () => {
    try {
      const [pRes, dRes] = await Promise.all([
        apiFetch<{ projects: ProjectItem[] }>('/api/v1/projects'),
        apiFetch<{ deployments: DeploymentItem[] }>('/api/v1/deployments'),
      ]);
      setProjects(pRes.projects);
      setDeployments(dRes.deployments);
      if (!triggerForm.projectSlug && pRes.projects[0]) {
        setTriggerForm((f) => ({ ...f, projectSlug: pRes.projects[0].slug }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load deployments');
    }
  };

  const rescanProjects = async () => {
    setScanning(true);
    setError(null);
    try {
      const pRes = await apiFetch<{ projects: ProjectItem[] }>('/api/v1/projects/discover', {
        method: 'POST',
      });
      setProjects(pRes.projects);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-discovery failed');
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    load();
    const es = new EventSource('/api/v1/deployments/events/all', { withCredentials: true });
    es.addEventListener('deployment.update', () => {
      load();
    });
    return () => es.close();
  }, []);

  useEffect(() => {
    if (!selectedDepId) return;
    setStreamEvents([]);
    const es = new EventSource(`/api/v1/deployments/${selectedDepId}/events`, {
      withCredentials: true,
    });
    const push = (eventType: string) => (ev: Event) => {
      const me = ev as MessageEvent;
      setStreamEvents((prev) => [
        ...prev,
        { id: Number(me.lastEventId || prev.length + 1), eventType, payload: JSON.parse(me.data) },
      ]);
    };
    const types = [
      'deployment.queued',
      'preprod.building',
      'preprod.pulling',
      'preprod.starting',
      'preprod.healthcheck',
      'preprod.testing',
      'preprod.crash_report',
      'deployment.awaiting_approval',
      'prod.promoting',
      'prod.healthy',
      'deployment.rolled_back',
      'deployment.rejected',
      'deployment.failed',
    ];
    for (const t of types) es.addEventListener(t, push(t));
    return () => es.close();
  }, [selectedDepId]);

  const handleApprove = async (id: string) => {
    setError(null);
    if (totpEnabled && !totpCode.trim()) {
      setApprovingId(id);
      return;
    }
    try {
      await apiFetch(`/api/v1/deployments/${id}/approve`, {
        method: 'POST',
        body: JSON.stringify(totpCode ? { totpCode } : {}),
      });
      setApprovingId(null);
      setTotpCode('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed');
    }
  };

  const handleReject = async (id: string) => {
    setError(null);
    try {
      await apiFetch(`/api/v1/deployments/${id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Rejected from approval dashboard' }),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rejection failed');
    }
  };

  const handleRollback = async (projectId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/v1/projects/${projectId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ reason: '1-click reversal from dashboard' }),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rollback failed');
    }
  };

  const verifyBuildDirectoryPath = async (overridePath?: string) => {
    const targetPath = (overridePath ?? triggerForm.buildContextPath).trim();
    if (!targetPath) return;
    setVerifyingPath(true);
    setPathVerifyError(null);
    try {
      const res = await apiFetch<{ verification: BuildPathVerificationResult }>(
        '/api/v1/deployments/verify-path',
        {
          method: 'POST',
          body: JSON.stringify({
            buildContextPath: targetPath,
            projectSlug: triggerForm.projectSlug || undefined,
          }),
        },
      );
      setPathVerification(res.verification);
      setEnforceChecksum(res.verification.valid);
    } catch (err) {
      setPathVerification(null);
      setPathVerifyError(err instanceof Error ? err.message : 'Path verification failed');
    } finally {
      setVerifyingPath(false);
    }
  };

  const copyChecksum = (key: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedHashKey(key);
    setTimeout(() => setCopiedHashKey((cur) => (cur === key ? null : cur)), 1500);
  };

  const triggerDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const shouldEnforce =
      Boolean(
        enforceChecksum &&
          triggerForm.buildFromWorkspace &&
          pathVerification?.valid &&
          pathVerification.requestedPath === triggerForm.buildContextPath.trim() &&
          pathVerification.checksums.contextChecksum,
      );
    try {
      const res = await apiFetch<{ deploymentId: string }>('/api/v1/deployments', {
        method: 'POST',
        body: JSON.stringify({
          projectSlug: triggerForm.projectSlug,
          imageRef: triggerForm.imageRef,
          buildContextPath: triggerForm.buildContextPath.trim() || undefined,
          gitSha: triggerForm.gitSha || undefined,
          smokeCmd: triggerForm.smokeCmd || undefined,
          buildFromWorkspace: triggerForm.buildFromWorkspace,
          expectedContextChecksum: shouldEnforce
            ? pathVerification?.checksums.contextChecksum || undefined
            : undefined,
          expectedConfigChecksum: shouldEnforce
            ? pathVerification?.checksums.configChecksum || undefined
            : undefined,
        }),
      });
      setShowTrigger(false);
      setPathVerification(null);
      setPathVerifyError(null);
      setSelectedDepId(res.deploymentId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deploy trigger failed');
    }
  };

  const awaiting = deployments.filter((d) => d.status === 'awaiting_approval');

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">Zero-Downtime Deployments & Approvals</h2>
          <p className="text-xs text-slate-400">
            Projects auto-detected from workspace configs (Dockerfile / docker-compose.yml / dockerops.yml) and running containers
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={rescanProjects}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
            Rescan Projects
          </button>
          {canTrigger && projects.length > 0 && (
            <button
              onClick={() => {
                const targetProj =
                  projects.find((p) => p.slug === triggerForm.projectSlug) || projects[0];
                setTriggerForm((f) => ({ ...f, ...defaultTriggerValues(targetProj) }));
                setPathVerification(null);
                setPathVerifyError(null);
                setShowTrigger(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 px-3 py-1.5 text-xs font-semibold text-slate-950 cursor-pointer"
            >
              <Rocket className="h-3.5 w-3.5" />
              Trigger Preprod Deploy
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {/* Awaiting Approval Banner Cards */}
      {awaiting.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-300 flex items-center gap-2">
            <ShieldAlert className="h-4 w-4" />
            Pending Production Approval ({awaiting.length})
          </h3>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {awaiting.map((dep) => (
              <div
                key={dep.id}
                className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-5 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-white">{dep.projectName}</span>
                      <span className="rounded bg-amber-500/20 px-2 py-0.5 font-mono text-xs text-amber-300">
                        slot: {dep.targetSlot}
                      </span>
                    </div>
                    <div className="font-mono text-xs text-slate-300 mt-1">{dep.imageRef}</div>
                    {dep.buildContext && (
                      <div className="font-mono text-[11px] text-sky-300/90 mt-0.5 truncate max-w-xs" title={dep.buildContext}>
                        Dir: {dep.buildContext}
                      </div>
                    )}
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Triggered via <span className="uppercase">{dep.triggerChannel}</span> by{' '}
                      {dep.triggeredBy}
                    </div>
                  </div>
                  {dep.previewUrl && (
                    <a
                      href={dep.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1 text-xs text-sky-300 hover:bg-sky-500/20"
                    >
                      Preprod Preview
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                    <div className="text-slate-400 mb-0.5">Health Probe</div>
                    <div className="text-emerald-300 font-medium">
                      {dep.healthSummary?.reason || 'Healthy'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                    <div className="text-slate-400 mb-0.5">Smoke Test & Crashes</div>
                    <div className="text-emerald-300 font-medium">
                      {dep.testSummary?.passed ? 'Passed · 0 crashes' : 'Checked'}
                    </div>
                  </div>
                </div>

                {approvingId === dep.id && totpEnabled && (
                  <div className="flex items-center gap-2">
                    <input
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value)}
                      placeholder="Enter 6-digit 2FA code to authorize prod promotion"
                      className="flex-1 rounded-lg border border-amber-500/40 bg-slate-950 px-3 py-1.5 text-xs font-mono text-white"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between pt-1">
                  <button
                    onClick={() => setSelectedDepId(dep.id)}
                    className="inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300 cursor-pointer"
                  >
                    <Activity className="h-3.5 w-3.5" />
                    SSE Timeline
                  </button>
                  {canApprove && (
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => handleReject(dep.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-300 cursor-pointer"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        Reject
                      </button>
                      <button
                        onClick={() => handleApprove(dep.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3.5 py-1.5 text-xs font-semibold text-slate-950 cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Approve & Promote to Prod
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Auto-Detected Projects & Quick Reversal Cards */}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 text-sky-400" />
          Auto-Detected Projects & Quick Reversal ({projects.length})
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {projects.map((p) => (
            <div
              key={p.id}
              className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-white truncate">{p.name}</span>
                    {p.autoDetected && (
                      <span className="rounded bg-sky-500/15 border border-sky-500/30 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                        auto
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-xs text-slate-400 mt-0.5">
                    /{p.slug} · Prod :{p.prodPort} · Preprod :{p.preprodPort} · Port {p.containerPort}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    p.activeSlot
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {p.activeSlot ? `Live: ${p.activeSlot}` : 'Ready'}
                </span>
              </div>

              {p.detectedFiles && p.detectedFiles.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {p.detectedFiles.map((f) => (
                    <span
                      key={f}
                      className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                    >
                      <FileCode2 className="h-2.5 w-2.5 text-sky-400" />
                      {f}
                    </span>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-between pt-2 border-t border-slate-800/80 text-xs">
                <span className="text-slate-400">
                  Warm Rollback:{' '}
                  <strong className="text-slate-200">{p.warmSlot || 'None'}</strong>
                </span>
                <div className="flex items-center gap-2">
                  {canTrigger && (
                    <button
                      onClick={() => {
                        setTriggerForm((f) => ({
                          ...f,
                          ...defaultTriggerValues(p),
                        }));
                        setShowTrigger(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-2 py-1 text-xs text-sky-300 cursor-pointer"
                    >
                      <Rocket className="h-3 w-3" />
                      Deploy
                    </button>
                  )}
                  {canApprove && p.warmDeploymentId && (
                    <button
                      onClick={() => handleRollback(p.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-purple-500/40 bg-purple-500/15 hover:bg-purple-500/25 px-2.5 py-1 text-xs font-medium text-purple-200 cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Quick Reversal
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
          {projects.length === 0 && (
            <div className="col-span-full rounded-xl border border-dashed border-slate-800 p-8 text-center text-sm text-slate-500">
              No projects detected in workspace or Docker Engine yet. Add a <code className="text-slate-300">Dockerfile</code>, <code className="text-slate-300">docker-compose.yml</code>, or <code className="text-slate-300">dockerops.yml</code> in your project directory and click Rescan.
            </div>
          )}
        </div>
      </div>

      {/* Deployment History Table */}
      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-800 text-xs uppercase text-slate-400 bg-slate-900/90">
            <tr>
              <th className="px-4 py-3">Project</th>
              <th className="px-4 py-3">Image / SHA</th>
              <th className="px-4 py-3">Channel</th>
              <th className="px-4 py-3">Slot</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Approved By</th>
              <th className="px-4 py-3 text-right">Events</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {deployments.map((d) => (
              <tr key={d.id} className="hover:bg-slate-800/30">
                <td className="px-4 py-3 font-medium text-white">
                  {d.projectName || d.projectSlug}
                </td>
                <td className="px-4 py-3 font-mono text-xs text-slate-300">
                  <div>{d.imageRef}</div>
                  {d.buildContext && (
                    <div className="text-[11px] text-sky-400/90 truncate max-w-[240px]" title={d.buildContext}>
                      {d.buildContext}
                    </div>
                  )}
                  {d.gitSha && <div className="text-slate-500">{d.gitSha.slice(0, 12)}</div>}
                </td>
                <td className="px-4 py-3 text-xs uppercase text-slate-400">{d.triggerChannel}</td>
                <td className="px-4 py-3 font-mono text-xs text-slate-300">{d.targetSlot}</td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                      STATUS_BADGES[d.status] || 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {d.status}
                  </span>
                  {d.errorMessage && (
                    <div className="text-[11px] text-rose-400 mt-1 max-w-[260px] truncate">
                      {d.errorMessage}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 text-xs text-slate-400">{d.approvedBy || '—'}</td>
                <td className="px-4 py-3 text-right">
                  <button
                    onClick={() => setSelectedDepId(d.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-xs text-sky-300 cursor-pointer"
                  >
                    <Activity className="h-3.5 w-3.5" />
                    SSE Log
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Trigger Deployment Modal */}
      {showTrigger && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={triggerDeploy}
            className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold text-white">Trigger Preprod Deployment</h3>
              <button
                type="button"
                onClick={() => {
                  setShowTrigger(false);
                  setPathVerification(null);
                  setPathVerifyError(null);
                }}
                className="text-slate-400 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">Auto-Detected Project</label>
                <select
                  required
                  value={triggerForm.projectSlug}
                  onChange={(e) => {
                    const nextProj = projects.find((p) => p.slug === e.target.value);
                    setTriggerForm((f) => ({
                      ...f,
                      ...defaultTriggerValues(nextProj),
                      projectSlug: e.target.value,
                    }));
                    setPathVerification(null);
                    setPathVerifyError(null);
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.slug}>
                      {p.name} ({p.slug})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Docker Image Reference</label>
                <input
                  required
                  value={triggerForm.imageRef}
                  onChange={(e) => setTriggerForm({ ...triggerForm, imageRef: e.target.value })}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">
                  Build Directory Path <span className="text-slate-500">(optional · Preprod test → Prod)</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    value={triggerForm.buildContextPath}
                    onChange={(e) => {
                      const val = e.target.value;
                      setTriggerForm((f) => ({
                        ...f,
                        buildContextPath: val,
                        buildFromWorkspace: val.trim() ? true : Boolean(selectedProject?.buildContext),
                      }));
                      setPathVerification(null);
                      setPathVerifyError(null);
                    }}
                    placeholder="/home/ubuntu/my-app or /projects/my-app"
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono placeholder-slate-600"
                  />
                  {triggerForm.buildContextPath.trim() && (
                    <button
                      type="button"
                      disabled={verifyingPath}
                      onClick={() => verifyBuildDirectoryPath()}
                      className="inline-flex items-center gap-1.5 shrink-0 rounded-lg border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-50 px-3 py-2 text-xs font-medium text-sky-300 cursor-pointer"
                    >
                      <ShieldCheck className={`h-3.5 w-3.5 ${verifyingPath ? 'animate-pulse' : ''}`} />
                      {verifyingPath ? 'Verifying...' : 'Verify Path'}
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Server path containing the Dockerfile or docker-compose.yml (even outside <code>PROJECTS_ROOT</code>) to build &amp; test in Preprod before promoting to Prod.
                </p>
                {!triggerForm.buildContextPath.trim() && selectedProject?.configPath && (
                  <button
                    type="button"
                    onClick={() => {
                      const nextPath = selectedProject.configPath || '';
                      setTriggerForm((f) => ({
                        ...f,
                        buildContextPath: nextPath,
                        buildFromWorkspace: true,
                      }));
                      setPathVerification(null);
                      setPathVerifyError(null);
                    }}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 px-2 py-1 text-[11px] font-mono text-sky-300 cursor-pointer"
                  >
                    Use detected path: {selectedProject.configPath}
                  </button>
                )}

                {pathVerifyError && (
                  <div className="mt-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                    {pathVerifyError}
                  </div>
                )}

                {pathVerification && (
                  <div
                    className={`mt-2.5 rounded-xl border p-3 space-y-2.5 ${
                      pathVerification.status === 'invalid'
                        ? 'border-rose-500/40 bg-rose-950/25'
                        : pathVerification.status === 'warnings'
                          ? 'border-amber-500/40 bg-amber-950/20'
                          : 'border-emerald-500/40 bg-emerald-950/20'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-semibold">
                        {pathVerification.status === 'invalid' ? (
                          <XCircle className="h-4 w-4 text-rose-400" />
                        ) : pathVerification.status === 'warnings' ? (
                          <AlertTriangle className="h-4 w-4 text-amber-400" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        )}
                        <span
                          className={
                            pathVerification.status === 'invalid'
                              ? 'text-rose-200'
                              : pathVerification.status === 'warnings'
                                ? 'text-amber-200'
                                : 'text-emerald-200'
                          }
                        >
                          {pathVerification.status === 'invalid'
                            ? 'Verification Failed'
                            : pathVerification.status === 'warnings'
                              ? 'Verified with Warnings'
                              : 'Path & Config Verified'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
                        <span className="text-emerald-400">{pathVerification.summary.passed} pass</span>
                        {pathVerification.summary.warnings > 0 && (
                          <span className="text-amber-300">{pathVerification.summary.warnings} warn</span>
                        )}
                        {pathVerification.summary.failed > 0 && (
                          <span className="text-rose-300">{pathVerification.summary.failed} fail</span>
                        )}
                      </div>
                    </div>

                    {pathVerification.resolvedTarget && (
                      <div className="rounded-lg border border-slate-800/80 bg-slate-950/80 px-2.5 py-2 space-y-1 font-mono text-[11px] text-slate-300">
                        <div className="flex flex-wrap gap-x-4 gap-y-0.5">
                          <span>
                            <span className="text-slate-500">Dockerfile:</span>{' '}
                            {pathVerification.resolvedTarget.dockerfile}
                          </span>
                          {pathVerification.resolvedTarget.composeFile && (
                            <span>
                              <span className="text-slate-500">Compose:</span>{' '}
                              {pathVerification.resolvedTarget.composeFile}
                              {pathVerification.resolvedTarget.composeService
                                ? ` (${pathVerification.resolvedTarget.composeService})`
                                : ''}
                            </span>
                          )}
                          {pathVerification.resolvedTarget.containerPort && (
                            <span>
                              <span className="text-slate-500">Port:</span>{' '}
                              {pathVerification.resolvedTarget.containerPort}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-slate-400" title={pathVerification.resolvedTarget.contextDir}>
                          <span className="text-slate-500">Context:</span>{' '}
                          {pathVerification.resolvedTarget.contextDir}
                        </div>
                      </div>
                    )}

                    {/* Checksums */}
                    {(pathVerification.checksums.contextChecksum ||
                      pathVerification.checksums.configChecksum) && (
                      <div className="rounded-lg border border-slate-800/80 bg-slate-950/80 px-2.5 py-2 space-y-1.5 text-[11px]">
                        <div className="flex items-center justify-between text-slate-400">
                          <span className="font-semibold text-slate-300">SHA-256 Checksums</span>
                          <span className="font-mono text-slate-500">
                            {pathVerification.checksums.fileCount} files ·{' '}
                            {formatBytes(pathVerification.checksums.totalSizeBytes)}
                            {pathVerification.checksums.ignoredCount > 0
                              ? ` · ${pathVerification.checksums.ignoredCount} ignored`
                              : ''}
                          </span>
                        </div>
                        {pathVerification.checksums.contextChecksum && (
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span className="text-slate-500 shrink-0">Context:</span>
                            <span
                              className="text-sky-300 truncate flex-1"
                              title={pathVerification.checksums.contextChecksum}
                            >
                              {pathVerification.checksums.contextChecksum}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                copyChecksum('context', pathVerification.checksums.contextChecksum!)
                              }
                              className="text-slate-400 hover:text-white cursor-pointer shrink-0"
                              title="Copy context SHA-256"
                            >
                              {copiedHashKey === 'context' ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        )}
                        {pathVerification.checksums.configChecksum && (
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span className="text-slate-500 shrink-0">Config:</span>
                            <span
                              className="text-indigo-300 truncate flex-1"
                              title={pathVerification.checksums.configChecksum}
                            >
                              {pathVerification.checksums.configChecksum}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                copyChecksum('config', pathVerification.checksums.configChecksum!)
                              }
                              className="text-slate-400 hover:text-white cursor-pointer shrink-0"
                              title="Copy config SHA-256"
                            >
                              {copiedHashKey === 'config' ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        )}
                        {pathVerification.checksums.files.length > 0 && (
                          <div className="pt-1 border-t border-slate-800/80 space-y-0.5 font-mono text-[10px]">
                            {pathVerification.checksums.files.map((f) => (
                              <div key={`${f.role}-${f.path}`} className="flex items-center justify-between gap-2">
                                <span className={f.exists ? 'text-slate-300 truncate' : 'text-rose-300 truncate'}>
                                  {f.path}
                                </span>
                                <span className="text-slate-500 shrink-0">
                                  {f.sha256 ? f.sha256.slice(0, 12) : 'missing'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Checks list */}
                    <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                      {pathVerification.checks.map((chk) => (
                        <div
                          key={chk.id}
                          className="flex items-start gap-2 rounded-lg border border-slate-800/70 bg-slate-950/60 px-2.5 py-1.5 text-[11px]"
                        >
                          {chk.status === 'fail' ? (
                            <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0 mt-0.5" />
                          ) : chk.status === 'warn' ? (
                            <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0">
                            <div className="font-medium text-slate-200">{chk.title}</div>
                            <div className="text-slate-400 break-words">{chk.detail}</div>
                          </div>
                        </div>
                      ))}
                    </div>

                    {pathVerification.valid && pathVerification.checksums.contextChecksum && (
                      <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer pt-0.5">
                        <input
                          type="checkbox"
                          checked={enforceChecksum}
                          onChange={(e) => setEnforceChecksum(e.target.checked)}
                          className="rounded border-slate-700 bg-slate-950"
                        />
                        Enforce verified SHA-256 checksum on build (abort if directory changes)
                      </label>
                    )}
                  </div>
                )}
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Git SHA (optional)</label>
                <input
                  value={triggerForm.gitSha}
                  onChange={(e) => setTriggerForm({ ...triggerForm, gitSha: e.target.value })}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono"
                />
              </div>
              <label
                className={`flex items-center gap-2 pt-1 ${
                  hasBuildSource
                    ? 'text-slate-300 cursor-pointer'
                    : 'text-slate-500 cursor-not-allowed'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={!hasBuildSource}
                  checked={hasBuildSource && triggerForm.buildFromWorkspace}
                  onChange={(e) =>
                    setTriggerForm({ ...triggerForm, buildFromWorkspace: e.target.checked })
                  }
                  className="rounded border-slate-700 bg-slate-950"
                />
                Build image from directory Dockerfile / docker-compose.yml
              </label>
              {!hasBuildSource && selectedProject && (
                <p className="text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                  No workspace Dockerfile/compose found under <code>PROJECTS_ROOT</code> for{' '}
                  <code>{selectedProject.slug}</code>. Enter a Build Directory Path above or use a local/registry image
                  {selectedProject.defaultImage
                    ? ` (detected: ${selectedProject.defaultImage})`
                    : ''}
                  .
                </p>
              )}
            </div>
            <button
              type="submit"
              disabled={Boolean(pathVerification && !pathVerification.valid && triggerForm.buildFromWorkspace)}
              className="w-full rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 disabled:cursor-not-allowed py-2 text-sm font-semibold text-slate-950 cursor-pointer"
            >
              {pathVerification && !pathVerification.valid && triggerForm.buildFromWorkspace
                ? 'Fix Failed Path Checks Before Launching'
                : 'Launch Preprod & Stream SSE'}
            </button>
          </form>
        </div>
      )}

      {/* SSE Event Stream Drawer */}
      {selectedDepId && (
        <div className="fixed inset-0 z-50 bg-black/70 flex justify-end">
          <div className="h-full w-full max-w-xl bg-slate-900 border-l border-slate-800 p-6 flex flex-col">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-semibold text-white">Live Deployment SSE Stream</h3>
                <p className="font-mono text-xs text-slate-400">{selectedDepId}</p>
              </div>
              <button
                onClick={() => setSelectedDepId(null)}
                className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-2 font-mono text-xs">
              {streamEvents.map((ev) => (
                <div
                  key={`${ev.id}-${ev.eventType}`}
                  className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-1"
                >
                  <div className="flex items-center justify-between text-sky-400 font-semibold">
                    <span>{ev.eventType}</span>
                    <span className="text-slate-500">#{ev.id}</span>
                  </div>
                  <pre className="text-slate-300 whitespace-pre-wrap break-all">
                    {JSON.stringify(ev.payload, null, 2)}
                  </pre>
                </div>
              ))}
              {streamEvents.length === 0 && (
                <div className="text-slate-500 text-center py-10">Listening for SSE events...</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
