import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { DiffView } from './DiffView';
import { X, Wrench, CheckCircle2, AlertTriangle, RotateCcw, Play, RefreshCw, ShieldAlert } from 'lucide-react';

interface FixStep {
  id: string;
  step_order: number;
  action_type: string;
  params_json: string;
  title: string;
  rationale: string;
  impact: string;
  risk: 'low' | 'medium' | 'high';
  reversible: number;
  rollback_hint: string | null;
  preview_diff: string | null;
  backup_path: string | null;
  status: 'pending' | 'approved' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'rolled_back';
  output_text: string | null;
  error: string | null;
}

interface FixSession {
  id: string;
  status: 'inspecting' | 'ready' | 'executing' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  round: number;
  inspection_log: string[];
  plan_summary: string | null;
  manual_fallback: string | null;
  verification: { resolved: boolean; resolved_finding_indices?: number[]; summary: string } | null;
  error: string | null;
}

interface FixPayload {
  session: FixSession | null;
  steps: FixStep[];
  companion_online: boolean;
  has_agent?: boolean;
}

const RISK_STYLE: Record<string, { bg: string; color: string }> = {
  low:    { bg: '#14532d', color: 'var(--success)' },
  medium: { bg: '#451a03', color: 'var(--warning)' },
  high:   { bg: '#450a0a', color: 'var(--danger)' },
};

export function FixDrawer({
  investigationId,
  findingIndex,
  findingIssue,
  onResolved,
  onClose,
}: {
  investigationId: string;
  findingIndex: number;
  findingIssue: string;
  onResolved: (resolvedIndices: number[]) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<FixPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmHighRisk, setConfirmHighRisk] = useState(false);
  const [reviseMsg, setReviseMsg] = useState('');

  async function loadInitial() {
    setLoading(true);
    setError('');
    try {
      const res = await api.get<FixPayload>(
        `/api/detective/fix/by-finding?investigation_id=${encodeURIComponent(investigationId)}&finding_index=${findingIndex}`,
      );
      setData(res);
      if (res.steps?.length) {
        setSelectedIds(new Set(res.steps.map(s => s.id)));
      }
      if (!res.session && res.companion_online) {
        const started = await api.post<FixPayload>('/api/detective/fix/start', {
          investigation_id: investigationId,
          finding_index: findingIndex,
        });
        setData(started);
        setSelectedIds(new Set(started.steps.map(s => s.id)));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load fix session.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadInitial();
  }, [investigationId, findingIndex]);

  // Poll while inspecting or executing
  useEffect(() => {
    const status = data?.session?.status;
    if (!data?.session || (status !== 'inspecting' && status !== 'executing')) return;

    const timer = setInterval(() => {
      const id = data.session!.id;
      const req = status === 'inspecting'
        ? api.post<FixPayload>(`/api/detective/fix/${id}/advance`)
        : api.get<FixPayload>(`/api/detective/fix/${id}`);

      void req.then((next) => {
        setData(next);
        if (next.session?.status === 'ready' && next.steps.length > 0) {
          setSelectedIds(new Set(next.steps.map(s => s.id)));
        }
      }).catch((e) => {
        setError(e instanceof Error ? e.message : 'Polling failed');
      });
    }, 1500);

    return () => clearInterval(timer);
  }, [data?.session?.id, data?.session?.status]);

  async function startFresh() {
    setBusy(true);
    setError('');
    try {
      const started = await api.post<FixPayload>('/api/detective/fix/start', {
        investigation_id: investigationId,
        finding_index: findingIndex,
      });
      setData(started);
      setSelectedIds(new Set(started.steps.map(s => s.id)));
      setConfirmHighRisk(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start inspection.');
    } finally {
      setBusy(false);
    }
  }

  async function revise() {
    if (!data?.session || !reviseMsg.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.post<FixPayload>(`/api/detective/fix/${data.session.id}/revise`, {
        message: reviseMsg.trim(),
      });
      setData(next);
      setSelectedIds(new Set(next.steps.map(s => s.id)));
      setReviseMsg('');
      setConfirmHighRisk(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revise plan.');
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!data?.session || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.post<FixPayload>(`/api/detective/fix/${data.session.id}/approve`, {
        step_ids: [...selectedIds],
        confirm_high_risk: confirmHighRisk,
      });
      setData(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed.');
    } finally {
      setBusy(false);
    }
  }

  async function rollback(stepId: string) {
    if (!data?.session || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.post<FixPayload>(`/api/detective/fix/${data.session.id}/rollback/${stepId}`);
      setData(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Rollback failed.');
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    if (!data?.session || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.post<FixPayload>(`/api/detective/fix/${data.session.id}/verify`);
      setData(next);
      const v = next.session?.verification;
      if (v?.resolved_finding_indices?.length) {
        onResolved(v.resolved_finding_indices);
      } else if (v?.resolved && findingIndex >= 0) {
        onResolved([findingIndex]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  }

  const session = data?.session ?? null;
  const steps = data?.steps ?? [];
  const selectedHighRisk = steps.some(s => selectedIds.has(s.id) && s.risk === 'high');

  return (
    <>
      <div
        onClick={onClose}
        style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 100 }}
      />
      <div style={{
        position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(640px, 100vw)',
        background: 'var(--bg-card)', borderLeft: '1px solid var(--border)',
        zIndex: 101, display: 'flex', flexDirection: 'column',
        animation: 'slideInRight 0.2s ease',
      }}>
        {/* Header */}
        <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <Wrench size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <div style={{ flex: 1, fontWeight: 600, fontSize: 14, marginLeft: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {findingIndex === -1 ? `Fix Issue: ${findingIssue}` : `Fix: ${findingIssue}`}
          </div>
          {session && session.status !== 'inspecting' && session.status !== 'executing' && (
            <button
              type="button"
              className="btn-ghost"
              style={{ fontSize: 12, padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 5 }}
              onClick={() => void startFresh()}
              disabled={busy}
            >
              <RefreshCw size={12} /> Re-inspect
            </button>
          )}
          <button type="button" className="btn-ghost" style={{ padding: '5px 7px' }} onClick={onClose} title="Close">
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {loading && <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>Loading fix session…</div>}

          {error && <div className="error-msg" style={{ marginTop: 0 }}>{error}</div>}

          {!loading && data && !data.companion_online && !session && (
            <div className="card" style={{ borderColor: 'var(--warning)' }}>
              <div style={{ fontWeight: 600, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={16} style={{ color: 'var(--warning)' }} />
                Unraid Companion Agent {data.has_agent ? 'is offline' : 'not configured'}
              </div>
              <p style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.55, marginBottom: 12 }}>
                To inspect container configs, Unraid XML templates, and apply fixes safely, connect the lightweight
                UnraidWatch Companion container on your Unraid server.
              </p>
              <Link to="/settings/companion" className="btn-primary" style={{ display: 'inline-block', padding: '7px 14px', fontSize: 13 }}>
                Set up Companion Agent
              </Link>
            </div>
          )}

          {session?.status === 'inspecting' && (
            <div className="card">
              <div style={{ fontWeight: 600, marginBottom: 8 }}>Inspecting live Unraid state…</div>
              <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
                Running read-only checks on your server before proposing changes.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {session.inspection_log.map((item, idx) => (
                  <div key={idx} style={{ fontFamily: 'monospace', fontSize: 11.5, color: 'var(--text-muted)', background: 'var(--bg)', padding: '5px 8px', borderRadius: 6 }}>
                    {item}
                  </div>
                ))}
              </div>
            </div>
          )}

          {session && session.status !== 'inspecting' && (
            <>
              {session.plan_summary && (
                <div style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 12, fontSize: 13, lineHeight: 1.55 }}>
                  {session.plan_summary}
                </div>
              )}

              {steps.map((step) => {
                const checked = selectedIds.has(step.id);
                const riskStyle = RISK_STYLE[step.risk] ?? RISK_STYLE.high;
                const isReady = session.status === 'ready';

                return (
                  <div
                    key={step.id}
                    className="card"
                    style={{
                      padding: 14,
                      opacity: step.status === 'skipped' ? 0.55 : 1,
                      borderLeft: `3px solid ${
                        step.status === 'succeeded' ? 'var(--success)'
                        : step.status === 'failed' ? 'var(--danger)'
                        : riskStyle.color
                      }`,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 8 }}>
                      {isReady && (
                        <input
                          type="checkbox"
                          style={{ width: 'auto', marginTop: 3 }}
                          checked={checked}
                          onChange={(e) => {
                            const next = new Set(selectedIds);
                            e.target.checked ? next.add(step.id) : next.delete(step.id);
                            setSelectedIds(next);
                          }}
                        />
                      )}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                          <span style={{ fontWeight: 600, fontSize: 14 }}>{step.title}</span>
                          <span className="badge" style={{ background: riskStyle.bg, color: riskStyle.color }}>
                            {step.risk} risk
                          </span>
                          {step.status !== 'pending' && (
                            <span className="badge" style={{ background: 'var(--bg-hover)', color: 'var(--text)' }}>
                              {step.status}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', fontFamily: 'monospace' }}>
                          {step.action_type}
                        </div>
                      </div>
                    </div>

                    <p style={{ fontSize: 13, lineHeight: 1.5, marginBottom: 8 }}>{step.rationale}</p>

                    <div style={{ fontSize: 12.5, background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.25)', borderRadius: 6, padding: '7px 10px', marginBottom: 8 }}>
                      <strong>Impact:</strong> {step.impact}
                    </div>

                    {step.rollback_hint && (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                        <strong>Rollback:</strong> {step.rollback_hint}
                      </div>
                    )}

                    {step.preview_diff && (
                      <div style={{ marginTop: 8 }}>
                        <DiffView content={step.preview_diff} isShell={step.action_type === 'shell.run'} />
                      </div>
                    )}

                    {step.output_text && (
                      <pre style={{ marginTop: 8, padding: 10, fontSize: 11.5, maxHeight: 180 }}>{step.output_text}</pre>
                    )}

                    {step.error && (
                      <div className="error-msg" style={{ marginTop: 8 }}>{step.error}</div>
                    )}

                    {step.backup_path && step.status === 'succeeded' && (
                      <div style={{ marginTop: 10 }}>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ fontSize: 12, padding: '4px 10px', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                          onClick={() => void rollback(step.id)}
                          disabled={busy}
                        >
                          <RotateCcw size={12} /> Restore backup
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {session.manual_fallback && (
                <div className="card" style={{ padding: 14 }}>
                  <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: 6 }}>
                    Manual steps
                  </div>
                  <pre style={{ margin: 0, padding: 10, fontSize: 12 }}>{session.manual_fallback}</pre>
                </div>
              )}

              {session.verification && (
                <div className="card" style={{
                  padding: 14,
                  borderColor: session.verification.resolved ? 'var(--success)' : 'var(--warning)',
                }}>
                  <div style={{ fontWeight: 600, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                    <CheckCircle2 size={15} style={{ color: session.verification.resolved ? 'var(--success)' : 'var(--warning)' }} />
                    {session.verification.resolved ? 'Verified resolved' : 'Verification inconclusive'}
                  </div>
                  <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>{session.verification.summary}</p>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer actions */}
        {session && (session.status === 'ready' || session.status === 'completed' || session.status === 'failed') && (
          <div style={{ padding: '12px 16px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
            {session.status === 'ready' && (
              <>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    value={reviseMsg}
                    onChange={e => setReviseMsg(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') void revise(); }}
                    placeholder="Ask to adjust the plan (e.g. 'Use 4GB RAM instead of 2GB')…"
                    disabled={busy}
                    style={{ flex: 1, fontSize: 13 }}
                  />
                  <button type="button" className="btn-ghost" onClick={() => void revise()} disabled={busy || !reviseMsg.trim()}>
                    Revise
                  </button>
                </div>

                {selectedHighRisk && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', letterSpacing: 0, fontSize: 12.5, color: 'var(--danger)', cursor: 'pointer', marginBottom: 0 }}>
                    <input
                      type="checkbox"
                      style={{ width: 'auto' }}
                      checked={confirmHighRisk}
                      onChange={e => setConfirmHighRisk(e.target.checked)}
                    />
                    <ShieldAlert size={14} />
                    I have reviewed the high-risk step(s) and approve execution.
                  </label>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || selectedIds.size === 0 || (selectedHighRisk && !confirmHighRisk)}
                    onClick={() => void approve()}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <Play size={13} />
                    {busy ? 'Applying…' : `Approve & Apply (${selectedIds.size})`}
                  </button>
                </div>
              </>
            )}

            {(session.status === 'completed' || session.status === 'failed') && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 12.5, color: session.status === 'completed' ? 'var(--success)' : 'var(--danger)' }}>
                  {session.status === 'completed' ? 'All approved steps completed.' : `Execution failed: ${session.error ?? ''}`}
                </span>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  onClick={() => void verify()}
                  style={{ fontSize: 13 }}
                >
                  {busy ? 'Verifying…' : 'Verify Fix'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
