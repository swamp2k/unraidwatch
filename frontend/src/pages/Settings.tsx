import { useState, FormEvent, useEffect } from 'react';
import { Routes, Route, NavLink, useSearchParams } from 'react-router-dom';
import { TopBar } from '../components/layout/TopBar';
import { api, API_BASE } from '../lib/api';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  pushSupported,
  notificationPermission,
  getExistingSubscription,
  subscribeToPush,
  unsubscribeFromPush,
  sendTestPush,
} from '../lib/push';

function ServerConfig() {
  const qc = useQueryClient();
  const { data } = useQuery<{ label: string; url: string; verified_at: number | null; availability_enabled: number } | null>({
    queryKey: ['server-config'],
    queryFn: () => api.get('/api/server'),
  });
  const [label, setLabel] = useState('My Tower');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [msg, setMsg] = useState('');
  const [msgOk, setMsgOk] = useState(true);
  const [testing, setTesting] = useState(false);

  const [availabilityEnabled, setAvailabilityEnabled] = useState(false);

  useEffect(() => {
    if (data) {
      setLabel(data.label);
      setUrl(data.url);
      setAvailabilityEnabled(!!data.availability_enabled);
    }
  }, [data]);

  const toggleAvailability = useMutation({
    mutationFn: (enabled: boolean) => api.patch('/api/server/availability', { enabled }),
    onMutate: (enabled) => setAvailabilityEnabled(enabled),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['server-config'] }),
    onError: () => setAvailabilityEnabled(!!data?.availability_enabled),
  });

  function ok(s: string)  { setMsg(s); setMsgOk(true); }
  function err(s: string) { setMsg(s); setMsgOk(false); }

  const save = useMutation({
    mutationFn: () => {
      if (!url.trim())    throw new Error('URL is required.');
      if (!apiKey.trim()) throw new Error('API Key is required.');
      return api.put('/api/server', { label, url: url.trim(), api_key: apiKey.trim() });
    },
    onSuccess: () => ok('Saved.'),
    onError:   (e) => err(e instanceof Error ? e.message : 'Save failed.'),
  });

  async function testConn() {
    setTesting(true);
    try { await api.post('/api/server/test'); ok('Connection successful!'); }
    catch (e) { err(e instanceof Error ? e.message : 'unknown'); }
    finally { setTesting(false); }
  }

  return (
    <div className="card" style={{ maxWidth: 520 }}>
      <h3 style={{ fontWeight: 600, marginBottom: 16 }}>Unraid Server</h3>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <div className="form-row"><label>Label</label><input value={label} onChange={e => setLabel(e.target.value)} /></div>
        <div className="form-row"><label>URL</label><input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://unraid-api.jeppesen.cc" /></div>
        <div className="form-row"><label>API Key</label><input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={data ? '(saved — paste new to update)' : 'Paste API key'} /></div>
        {msg && <p style={{ color: msgOk ? 'var(--success)' : 'var(--danger)', fontSize: 13, marginBottom: 8 }}>{msg}</p>}
        <div className="form-actions">
          <button type="button" className="btn-ghost" onClick={() => void testConn()} disabled={testing}>{testing ? 'Testing…' : 'Test connection'}</button>
          <button type="submit" className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</button>
        </div>
      </form>

      {data && (
        <div style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid var(--border)' }}>
          <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 4 }}>Availability monitoring</div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
            Alert when the server goes offline, and again when it comes back. Checks every minute with a 2-minute grace period before alerting.
          </p>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, textTransform: 'none', letterSpacing: 0, fontSize: 14, cursor: 'pointer' }}>
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={availabilityEnabled}
              disabled={toggleAvailability.isPending}
              onChange={e => toggleAvailability.mutate(e.target.checked)}
            />
            Alert when server goes offline
          </label>
        </div>
      )}
    </div>
  );
}

interface PaseoProxyStatus {
  configured: boolean;
  url: string | null;
  hasKey: boolean;
  hasAccessToken: boolean;
  reachable: boolean;
  defaultModel: string | null;
  providers: string[];
  error: string | null;
}

function AIConfig() {
  const { data } = useQuery<{ provider: string; default_model: string } | null>({
    queryKey: ['ai-config'],
    queryFn: () => api.get('/api/ai-config'),
  });
  const {
    data: proxyStatus,
    isFetching: proxyChecking,
    refetch: recheckProxy,
  } = useQuery<PaseoProxyStatus>({
    queryKey: ['ai-proxy-status'],
    queryFn: () => api.get('/api/ai-config/proxy-status'),
  });
  const [provider, setProvider] = useState('claude');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('claude-haiku-4-5');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (data) { setProvider(data.provider); setModel(data.default_model); }
  }, [data]);

  const modelsByProvider: Record<string, string[]> = {
    claude: ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-8'],
    gemini: ['gemini-1.5-flash', 'gemini-1.5-pro'],
    openai: ['gpt-4o-mini', 'gpt-4o'],
  };

  const save = useMutation({ mutationFn: () => api.put('/api/ai-config', { provider, api_key: apiKey, default_model: model }), onSuccess: () => setMsg('Saved.') });

  const proxyBadge = !proxyStatus
    ? { label: 'Checking…', color: 'var(--text-muted)' }
    : proxyStatus.configured && proxyStatus.reachable
      ? { label: 'Active (Online)', color: 'var(--success)' }
      : proxyStatus.configured
        ? { label: 'Offline — using fallback', color: 'var(--warning, #f59e0b)' }
        : proxyStatus.url
          ? { label: 'Missing Worker secret', color: 'var(--warning, #f59e0b)' }
          : { label: 'Not configured', color: 'var(--text-muted)' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 520 }}>
      {proxyStatus?.url && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8 }}>
            <h3 style={{ fontWeight: 600, margin: 0 }}>Paseo Subscription Proxy (Primary)</h3>
            <span style={{ fontSize: 12, fontWeight: 600, color: proxyBadge.color }}>
              ● {proxyBadge.label}
            </span>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12, lineHeight: 1.5 }}>
            {proxyStatus.configured
              ? 'Anthropic Claude and OpenAI requests route through your Unraid Paseo subscription pool first, and automatically fall back to the paid provider below if Unraid is offline or busy.'
              : 'PASEO_PROXY_URL is set on the Worker, but PASEO_PROXY_KEY secret is not configured yet. Requests currently go directly to the paid provider below.'}
          </p>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 }}>
            <div><strong>Endpoint:</strong> <code>{proxyStatus.url}</code></div>
            {proxyStatus.defaultModel && (
              <div><strong>Default model:</strong> <code>{proxyStatus.defaultModel}</code></div>
            )}
            {proxyStatus.providers.length > 0 && (
              <div><strong>Paseo providers:</strong> {proxyStatus.providers.join(', ')}</div>
            )}
            {proxyStatus.error && !proxyStatus.reachable && (
              <div style={{ color: 'var(--danger, #ef4444)' }}><strong>Health check:</strong> {proxyStatus.error}</div>
            )}
          </div>
          <button
            type="button"
            className="btn-secondary"
            disabled={proxyChecking}
            onClick={() => void recheckProxy()}
          >
            {proxyChecking ? 'Testing…' : 'Test connection'}
          </button>
        </div>
      )}

      <div className="card">
        <h3 style={{ fontWeight: 600, marginBottom: proxyStatus?.configured ? 4 : 16 }}>
          {proxyStatus?.configured ? 'Paid Fallback Provider' : 'AI Provider'}
        </h3>
        {proxyStatus?.configured && (
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 16 }}>
            Used automatically if Paseo on Unraid is unreachable. {provider === 'gemini' ? 'Note: Google Gemini calls go direct (not proxied through Paseo).' : ''}
          </p>
        )}
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
          <div className="form-row"><label>Provider</label>
            <select value={provider} onChange={e => { setProvider(e.target.value); setModel(modelsByProvider[e.target.value]![0]!); }}>
              <option value="claude">Anthropic Claude</option>
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI</option>
            </select>
          </div>
          <div className="form-row"><label>API Key</label><input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={data ? '(saved — paste new to update)' : ''} /></div>
          <div className="form-row"><label>Default model</label>
            <select value={model} onChange={e => setModel(e.target.value)}>
              {(modelsByProvider[provider] ?? []).map(m => <option key={m}>{m}</option>)}
            </select>
          </div>
          {msg && <p style={{ color: 'var(--success)', fontSize: 13, marginBottom: 8 }}>{msg}</p>}
          <div className="form-actions"><button type="submit" className="btn-primary">Save</button></div>
        </form>
      </div>
    </div>
  );
}

interface RetentionData { system: number; container: number; vm: number }

const DAY_OPTIONS = [1, 2, 3, 4, 5, 6, 7];

function RetentionConfig() {
  const { data, isLoading } = useQuery<RetentionData>({
    queryKey: ['retention-settings'],
    queryFn: () => api.get('/api/settings/retention'),
  });

  const [system, setSystem]       = useState(7);
  const [container, setContainer] = useState(7);
  const [vm, setVm]               = useState(7);
  const [msg, setMsg]             = useState('');

  useEffect(() => {
    if (data) {
      setSystem(data.system);
      setContainer(data.container);
      setVm(data.vm);
    }
  }, [data]);

  const save = useMutation({
    mutationFn: () => api.put('/api/settings/retention', { system, container, vm }),
    onSuccess: () => setMsg('Saved.'),
  });

  if (isLoading) return <div className="card" style={{ maxWidth: 520, color: 'var(--text-muted)', fontSize: 13 }}>Loading…</div>;

  return (
    <div className="card" style={{ maxWidth: 520 }}>
      <h3 style={{ fontWeight: 600, marginBottom: 4 }}>History Retention</h3>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 20 }}>
        How many days of historical chart data to keep. Older data is automatically purged.
      </p>

      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <RetentionRow label="Unraid System" sublabel="CPU, RAM, temperature, network charts" value={system} onChange={setSystem} />
        <RetentionRow label="Docker Containers" sublabel="Per-container CPU, RAM, network history" value={container} onChange={setContainer} />
        <RetentionRow label="Virtual Machines" sublabel="Reserved for future VM metrics" value={vm} onChange={setVm} />

        {msg && <p style={{ color: 'var(--success)', fontSize: 13, marginBottom: 8 }}>{msg}</p>}
        <div className="form-actions">
          <button type="submit" className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

function RetentionRow({ label, sublabel, value, onChange }: {
  label: string;
  sublabel: string;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
        <div>
          <div style={{ fontWeight: 500, fontSize: 14 }}>{label}</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{sublabel}</div>
        </div>
        <span style={{ fontWeight: 600, fontSize: 14, minWidth: 60, textAlign: 'right' }}>
          {value} {value === 1 ? 'day' : 'days'}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          type="range"
          min={1}
          max={7}
          step={1}
          value={value}
          onChange={e => onChange(parseInt(e.target.value))}
          style={{ flex: 1 }}
        />
        <div style={{ display: 'flex', gap: 1 }}>
          {DAY_OPTIONS.map(d => (
            <button
              key={d}
              type="button"
              className={value === d ? 'btn-primary' : 'btn-ghost'}
              style={{ padding: '2px 7px', fontSize: 11 }}
              onClick={() => onChange(d)}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

interface NotificationPrefs {
  email_alerts: boolean;
  push_alerts: boolean;
  alert_min_severity: string;
}

function NotificationConfig() {
  const qc = useQueryClient();
  const { data } = useQuery<NotificationPrefs>({
    queryKey: ['notification-prefs'],
    queryFn: () => api.get('/api/settings/notifications'),
  });

  const [emailAlerts, setEmailAlerts] = useState(true);
  const [pushAlerts, setPushAlerts]   = useState(false);
  const [severity, setSeverity]       = useState('warning');
  const [msg, setMsg]                 = useState('');

  // Device subscription state
  const supported = pushSupported();
  const [subscribed, setSubscribed] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>(supported ? notificationPermission() : 'denied');
  const [busy, setBusy]             = useState(false);
  const [deviceMsg, setDeviceMsg]   = useState('');
  const [deviceErr, setDeviceErr]   = useState(false);

  useEffect(() => {
    if (data) {
      setEmailAlerts(data.email_alerts);
      setPushAlerts(data.push_alerts);
      setSeverity(data.alert_min_severity);
    }
  }, [data]);

  useEffect(() => {
    if (!supported) return;
    void getExistingSubscription().then(sub => setSubscribed(!!sub));
  }, [supported]);

  const save = useMutation({
    mutationFn: (prefs: Partial<NotificationPrefs>) =>
      api.put('/api/settings/notifications', {
        email_alerts: emailAlerts,
        push_alerts: pushAlerts,
        alert_min_severity: severity,
        ...prefs,
      }),
    onSuccess: () => {
      setMsg('Saved.');
      void qc.invalidateQueries({ queryKey: ['notification-prefs'] });
    },
  });

  function devOk(s: string)  { setDeviceMsg(s); setDeviceErr(false); }
  function devErr(s: string) { setDeviceMsg(s); setDeviceErr(true); }

  async function enableDevice() {
    setBusy(true);
    setDeviceMsg('');
    try {
      await subscribeToPush();
      setSubscribed(true);
      setPermission(notificationPermission());
      // Turn on the push preference too, so alerts actually get delivered.
      setPushAlerts(true);
      save.mutate({ push_alerts: true });
      devOk('This device will now receive notifications.');
    } catch (e) {
      devErr(e instanceof Error ? e.message : 'Failed to enable notifications.');
    } finally {
      setBusy(false);
    }
  }

  async function disableDevice() {
    setBusy(true);
    setDeviceMsg('');
    try {
      await unsubscribeFromPush();
      setSubscribed(false);
      devOk('This device will no longer receive notifications.');
    } catch (e) {
      devErr(e instanceof Error ? e.message : 'Failed to disable notifications.');
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setDeviceMsg('');
    try {
      await sendTestPush();
      devOk('Test notification sent. It should appear shortly.');
    } catch (e) {
      devErr(e instanceof Error ? e.message : 'Failed to send test.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ maxWidth: 520 }}>
      <h3 style={{ fontWeight: 600, marginBottom: 4 }}>Notifications</h3>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 20 }}>
        Get alerted when monitors fire or alert rules trip — by email, or as push notifications on your phone.
      </p>

      {/* Per-device push */}
      <div style={{ marginBottom: 24, paddingBottom: 20, borderBottom: '1px solid var(--border)' }}>
        <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 6 }}>Push on this device</div>
        {!supported ? (
          <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            This browser doesn't support push notifications. On iPhone/iPad, first add UnraidWatch to your
            Home Screen, then open it from there to enable notifications.
          </p>
        ) : permission === 'denied' && !subscribed ? (
          <p style={{ fontSize: 13, color: 'var(--warning)' }}>
            Notifications are blocked in your browser settings. Re-enable them for this site, then reload.
          </p>
        ) : (
          <>
            <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
              {subscribed
                ? 'This device is registered for push notifications.'
                : 'Register this device to receive push notifications.'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {subscribed ? (
                <button type="button" className="btn-ghost" onClick={() => void disableDevice()} disabled={busy}>
                  {busy ? 'Working…' : 'Disable on this device'}
                </button>
              ) : (
                <button type="button" className="btn-primary" onClick={() => void enableDevice()} disabled={busy}>
                  {busy ? 'Working…' : 'Enable on this device'}
                </button>
              )}
              {subscribed && (
                <button type="button" className="btn-ghost" onClick={() => void test()} disabled={busy}>
                  Send test
                </button>
              )}
            </div>
          </>
        )}
        {deviceMsg && (
          <p style={{ color: deviceErr ? 'var(--danger)' : 'var(--success)', fontSize: 13, marginTop: 12 }}>{deviceMsg}</p>
        )}
      </div>

      {/* Delivery preferences */}
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate({}); }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, textTransform: 'none', letterSpacing: 0, fontSize: 14, marginBottom: 14, cursor: 'pointer' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={pushAlerts} onChange={e => setPushAlerts(e.target.checked)} />
          Send push notifications
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, textTransform: 'none', letterSpacing: 0, fontSize: 14, marginBottom: 14, cursor: 'pointer' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={emailAlerts} onChange={e => setEmailAlerts(e.target.checked)} />
          Send email notifications
        </label>
        <div className="form-row">
          <label>Minimum severity</label>
          <select value={severity} onChange={e => setSeverity(e.target.value)}>
            <option value="warning">Warning &amp; above</option>
            <option value="critical">Critical only</option>
          </select>
        </div>
        {msg && <p style={{ color: 'var(--success)', fontSize: 13, marginBottom: 8 }}>{msg}</p>}
        <div className="form-actions">
          <button type="submit" className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

interface IntegrationToken {
  id: string;
  name: string;
  consumer: string;
  hint: string;
  scope: string;
  scopes?: string[];
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

function when(ts: number | null): string {
  return ts ? new Date(ts * 1000).toLocaleString() : 'never';
}

function IntegrationsConfig() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery<{ contract_version: number; tokens: IntegrationToken[] }>({
    queryKey: ['integration-tokens'],
    queryFn: () => api.get('/api/integrations'),
  });

  const [name, setName] = useState('Nexus');
  const [consumer, setConsumer] = useState<'nexus' | 'mcp'>('nexus');
  const [allowDetective, setAllowDetective] = useState(false);
  const [allowShell, setAllowShell] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  const create = useMutation({
    mutationFn: () => {
      const scopes = ['read'];
      if (consumer === 'mcp') {
        if (allowDetective) scopes.push('detective');
        if (allowShell) scopes.push('shell');
      }
      return api.post<{ token: string }>('/api/integrations/tokens', { name, consumer, scopes });
    },
    onSuccess: (res) => {
      setIssued(res.token);
      setMsg('');
      void qc.invalidateQueries({ queryKey: ['integration-tokens'] });
    },
    onError: (e: Error) => setMsg(e.message),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/api/integrations/tokens/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['integration-tokens'] }),
    onError: (e: Error) => setMsg(e.message),
  });

  if (isLoading) return <div className="card" style={{ maxWidth: 640, color: 'var(--text-muted)', fontSize: 13 }}>Loading…</div>;

  const tokens = data?.tokens ?? [];

  return (
    <div className="card" style={{ maxWidth: 640 }}>
      <h3 style={{ fontWeight: 600, marginBottom: 4 }}>Integrations &amp; MCP Tokens</h3>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 20 }}>
        Bearer tokens for external apps (Nexus) and AI MCP clients. Read access is always included; MCP tokens can
        optionally propose Detective fixes or request Break-Glass terminal commands. Contract v{data?.contract_version ?? 1}.
      </p>

      <form onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
        <div className="form-row">
          <label>Type</label>
          <select
            value={consumer}
            onChange={e => {
              const next = e.target.value as 'nexus' | 'mcp';
              setConsumer(next);
              if (next === 'mcp' && name === 'Nexus') {
                setName('AI MCP Client');
                setAllowDetective(true);
                setAllowShell(true);
              } else if (next === 'nexus' && name === 'AI MCP Client') {
                setName('Nexus');
              }
            }}
          >
            <option value="nexus">Nexus (Read-only)</option>
            <option value="mcp">MCP AI Client (Claude / Gemini / Codex)</option>
          </select>
        </div>
        <div className="form-row"><label>Name</label><input value={name} onChange={e => setName(e.target.value)} placeholder={consumer === 'mcp' ? 'Gemini / Claude MCP' : 'Nexus'} /></div>
        {consumer === 'mcp' && (
          <div style={{ marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, textTransform: 'none', letterSpacing: 0, fontSize: 13.5, cursor: 'pointer' }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={allowDetective} onChange={e => setAllowDetective(e.target.checked)} />
              <span><code>detective</code> — Allow AI to save remediation proposals in Detective</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, textTransform: 'none', letterSpacing: 0, fontSize: 13.5, cursor: 'pointer' }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={allowShell} onChange={e => setAllowShell(e.target.checked)} />
              <span><code>shell</code> — Allow AI to request Break-Glass host terminal execution</span>
            </label>
          </div>
        )}
        <div className="form-actions">
          <button type="submit" className="btn-primary" disabled={create.isPending}>{create.isPending ? 'Creating…' : 'Create token'}</button>
        </div>
      </form>

      {issued && (
        <div style={{ marginTop: 16, padding: 14, border: '1px solid var(--border)', borderRadius: 8 }}>
          <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 6 }}>Copy this token now</div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
            It is shown once and cannot be recovered.
          </p>
          <code style={{ display: 'block', wordBreak: 'break-all', fontSize: 12, marginBottom: 10 }}>{issued}</code>
          <button type="button" className="btn-ghost" onClick={() => setIssued(null)}>Done</button>
        </div>
      )}

      {msg && <p style={{ color: 'var(--danger)', fontSize: 13, marginTop: 12 }}>{msg}</p>}

      <div style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid var(--border)' }}>
        <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 12 }}>Existing tokens</div>
        {tokens.length === 0 && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No tokens yet.</p>}
        {tokens.map(t => (
          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, opacity: t.revoked_at ? 0.5 : 1 }}>
                {t.name} <span style={{ color: 'var(--text-muted)' }}>· uwk_{t.hint}…</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {t.consumer} · scopes: {t.scope} · created {when(t.created_at)} · last used {when(t.last_used_at)}
                {t.revoked_at && ` · revoked ${when(t.revoked_at)}`}
              </div>
            </div>
            {!t.revoked_at && (
              <button type="button" className="btn-ghost" disabled={revoke.isPending} onClick={() => revoke.mutate(t.id)}>
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function CompanionConfig() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery<{
    online: boolean;
    agent: {
      id: string;
      name: string;
      version: string | null;
      last_seen_at: number | null;
      capabilities: Record<string, unknown>;
    } | null;
    tokens: Array<{
      id: string;
      name: string;
      hint: string;
      last_seen_at: number | null;
      revoked_at: number | null;
      created_at: number;
    }>;
    api_url: string;
  }>({
    queryKey: ['companion-status'],
    queryFn: () => api.get('/api/companion/status'),
    refetchInterval: 10_000,
  });

  const [name, setName] = useState('Unraid Companion');
  const [issued, setIssued] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  const create = useMutation({
    mutationFn: () => api.post<{ token: string }>('/api/companion/tokens', { name }),
    onSuccess: (res) => {
      setIssued(res.token);
      setMsg('');
      void qc.invalidateQueries({ queryKey: ['companion-status'] });
    },
    onError: (e: Error) => setMsg(e.message),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/api/companion/tokens/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['companion-status'] }),
    onError: (e: Error) => setMsg(e.message),
  });

  if (isLoading) return <div className="card" style={{ maxWidth: 680, color: 'var(--text-muted)', fontSize: 13 }}>Loading…</div>;

  const caps = data?.agent?.capabilities ?? {};
  const composeSnippet = `services:
  unraidwatch-agent:
    image: ghcr.io/swamp2k/unraidwatch-agent:latest
    container_name: unraidwatch-agent
    restart: unless-stopped
    # Uncomment both lines below + set ALLOW_REVIEWED_SHELL="true" to run approved shell commands on the Unraid host via nsenter
    # privileged: true
    # pid: host
    environment:
      UNRAIDWATCH_URL: "${data?.api_url ?? 'https://your-unraidwatch-worker.workers.dev'}"
      AGENT_TOKEN: "${issued ?? 'uwag_paste_your_token_here'}"
      ALLOW_REVIEWED_SHELL: "false"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /boot/config/plugins/dockerMan/templates-user:/host/templates
      - /boot/config/shares:/host/shares
      - /boot/config:/host/boot-config
      - /mnt/cache:/host/cache
      - /mnt/user/appdata:/host/appdata`;

  return (
    <div className="card" style={{ maxWidth: 680 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <h3 style={{ fontWeight: 600 }}>Companion Agent</h3>
        <span className={`badge ${data?.online ? 'badge-ok' : 'badge-stopped'}`}>
          {data?.online ? 'Online' : 'Offline'}
        </span>
      </div>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 16 }}>
        Outbound-only Docker container on Unraid that lets AI Detective inspect container configs, XML templates,
        and apply user-approved fixes without exposing any inbound ports.
      </p>

      {data?.agent && (
        <div style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 12, marginBottom: 18, fontSize: 12.5 }}>
          <div style={{ marginBottom: 6 }}>
            <strong>{data.agent.name}</strong> · v{data.agent.version ?? '?'} · last seen {when(data.agent.last_seen_at)}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(['docker_socket', 'templates', 'shares', 'boot_config', 'cache', 'appdata', 'allow_reviewed_shell', 'host_shell'] as const).map(k => (
              <span key={k} className={`badge ${caps[k] ? 'badge-ok' : 'badge-stopped'}`}>
                {k}: {caps[k] ? 'yes' : 'no'}
              </span>
            ))}
          </div>
        </div>
      )}

      <form onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
        <div className="form-row"><label>Agent Name</label><input value={name} onChange={e => setName(e.target.value)} /></div>
        <div className="form-actions">
          <button type="submit" className="btn-primary" disabled={create.isPending}>{create.isPending ? 'Creating…' : 'Create agent token'}</button>
        </div>
      </form>

      {issued && (
        <div style={{ marginTop: 16, padding: 14, border: '1px solid var(--accent)', borderRadius: 8 }}>
          <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 6 }}>Copy this token now</div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
            Shown once and cannot be recovered. Paste it into your Unraid container&apos;s <code>AGENT_TOKEN</code> env var.
          </p>
          <code style={{ display: 'block', wordBreak: 'break-all', fontSize: 12, marginBottom: 10 }}>{issued}</code>
          <button type="button" className="btn-ghost" onClick={() => setIssued(null)}>Done</button>
        </div>
      )}

      {msg && <p style={{ color: 'var(--danger)', fontSize: 13, marginTop: 12 }}>{msg}</p>}

      <div style={{ marginTop: 20 }}>
        <div style={{ fontWeight: 500, fontSize: 13, marginBottom: 8 }}>Docker Compose</div>
        <pre style={{ fontSize: 11.5, padding: 12, margin: 0 }}>{composeSnippet}</pre>
      </div>

      <div style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid var(--border)' }}>
        <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 12 }}>Agent tokens</div>
        {(data?.tokens ?? []).length === 0 && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No tokens yet.</p>}
        {(data?.tokens ?? []).map(t => (
          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, opacity: t.revoked_at ? 0.5 : 1 }}>
                {t.name} <span style={{ color: 'var(--text-muted)' }}>· uwag_{t.hint}…</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                created {when(t.created_at)} · last seen {when(t.last_seen_at)}
                {t.revoked_at && ` · revoked ${when(t.revoked_at)}`}
              </div>
            </div>
            {!t.revoked_at && (
              <button type="button" className="btn-ghost" disabled={revoke.isPending} onClick={() => revoke.mutate(t.id)}>
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

interface McpStatusResponse {
  mcp_endpoint: string;
  active_session: {
    id: string;
    reason: string;
    max_commands: number;
    commands_used: number;
    created_at: number;
    expires_at: number;
  } | null;
  pending_unlocks: Array<{
    id: string;
    command: string;
    reason: string;
    created_at: number;
    expires_at: number;
  }>;
  audit: Array<{
    id: string;
    tool_name: string;
    arguments_json: string;
    decision: string;
    exit_code: number | null;
    output_preview: string | null;
    duration_ms: number | null;
    created_at: number;
  }>;
}

function McpTerminalConfig() {
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const unlockId = searchParams.get('unlock');
  const unlockToken = searchParams.get('t');

  const { data, isLoading } = useQuery<McpStatusResponse>({
    queryKey: ['mcp-terminal-status'],
    queryFn: () => api.get('/api/mcp/status'),
    refetchInterval: 5_000,
  });

  const [reason, setReason] = useState('Interactive AI troubleshooting');
  const [durationMin, setDurationMin] = useState(15);
  const [maxCommands, setMaxCommands] = useState(15);
  const [msg, setMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const arm = useMutation({
    mutationFn: () => api.post('/api/mcp/break-glass', {
      reason,
      duration_min: durationMin,
      max_commands: maxCommands,
    }),
    onSuccess: () => {
      setMsg(`Break-Glass unlocked for ${durationMin} minutes.`);
      setErrMsg('');
      void qc.invalidateQueries({ queryKey: ['mcp-terminal-status'] });
    },
    onError: (e: Error) => { setErrMsg(e.message); setMsg(''); },
  });

  const kill = useMutation({
    mutationFn: () => api.delete('/api/mcp/break-glass'),
    onSuccess: () => {
      setMsg('Break-Glass terminal locked.');
      setErrMsg('');
      void qc.invalidateQueries({ queryKey: ['mcp-terminal-status'] });
    },
    onError: (e: Error) => { setErrMsg(e.message); setMsg(''); },
  });

  const resolvePushUnlock = useMutation({
    mutationFn: (decision: 'approve' | 'deny') =>
      api.post<{ ok: boolean; decision: string }>(`/api/mcp/unlock/${unlockId}/${decision}`, {
        token: unlockToken,
        duration_min: 15,
      }),
    onSuccess: (res) => {
      setMsg(res.decision === 'approved' ? 'One-tap request approved — terminal unlocked for 15 minutes.' : 'One-tap request denied.');
      setErrMsg('');
      setSearchParams({});
      void qc.invalidateQueries({ queryKey: ['mcp-terminal-status'] });
    },
    onError: (e: Error) => { setErrMsg(e.message); setMsg(''); },
  });

  if (isLoading) return <div className="card" style={{ maxWidth: 720, color: 'var(--text-muted)', fontSize: 13 }}>Loading…</div>;

  const active = data?.active_session;
  const nowSec = Math.floor(Date.now() / 1000);
  const remainingMin = active ? Math.max(1, Math.ceil((active.expires_at - nowSec) / 60)) : 0;
  const endpointUrl = data?.mcp_endpoint || `${API_BASE || window.location.origin}/mcp`;

  const mcpClientSnippet = JSON.stringify({
    mcpServers: {
      unraidwatch: {
        url: endpointUrl,
        headers: {
          Authorization: 'Bearer uwk_your_mcp_token_here',
        },
      },
    },
  }, null, 2);

  return (
    <div className="card" style={{ maxWidth: 720 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <h3 style={{ fontWeight: 600 }}>MCP AI Terminal</h3>
        <span className={`badge ${active ? 'badge-warning' : 'badge-ok'}`}>
          {active ? `UNLOCKED (${remainingMin}m left)` : 'LOCKED (Read-only)'}
        </span>
      </div>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 18 }}>
        Connect Gemini, Claude, or Codex directly to Unraid via Streamable HTTP MCP. Read-only diagnostics work anytime;
        raw host shell commands (<code>unraid_exec</code>) stay locked until you arm Break-Glass mode here or tap{' '}
        <strong>Unlock 15m</strong> on the Web Push prompt sent to your phone.
      </p>

      {unlockId && unlockToken && (
        <div style={{ padding: 14, marginBottom: 18, border: '1px solid var(--accent)', borderRadius: 8, background: 'var(--bg)' }}>
          <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>Pending one-tap unlock request</div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
            An AI client requested host terminal access on Unraid.
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn-primary" disabled={resolvePushUnlock.isPending} onClick={() => resolvePushUnlock.mutate('approve')}>
              Unlock for 15m
            </button>
            <button type="button" className="btn-ghost" disabled={resolvePushUnlock.isPending} onClick={() => resolvePushUnlock.mutate('deny')}>
              Deny
            </button>
          </div>
        </div>
      )}

      {active ? (
        <div style={{ padding: 14, marginBottom: 18, border: '1px solid var(--warning)', borderRadius: 8, background: 'var(--bg)' }}>
          <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>Break-Glass Terminal Armed</div>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
            Reason: {active.reason} · {active.commands_used}/{active.max_commands} commands used · expires {when(active.expires_at)}
          </div>
          <button type="button" className="btn-danger" disabled={kill.isPending} onClick={() => kill.mutate()}>
            {kill.isPending ? 'Locking…' : 'Lock Terminal Now'}
          </button>
        </div>
      ) : (
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); arm.mutate(); }} style={{ marginBottom: 18 }}>
          <div className="form-row">
            <label>Reason</label>
            <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Why are you unlocking host shell?" />
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div className="form-row" style={{ flex: 1, minWidth: 140 }}>
              <label>Duration (minutes)</label>
              <select value={durationMin} onChange={e => setDurationMin(Number(e.target.value))}>
                <option value={5}>5 minutes</option>
                <option value={15}>15 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={60}>60 minutes</option>
              </select>
            </div>
            <div className="form-row" style={{ flex: 1, minWidth: 140 }}>
              <label>Max commands</label>
              <select value={maxCommands} onChange={e => setMaxCommands(Number(e.target.value))}>
                <option value={5}>5 commands</option>
                <option value={15}>15 commands</option>
                <option value={30}>30 commands</option>
              </select>
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" className="btn-primary" disabled={arm.isPending}>
              {arm.isPending ? 'Unlocking…' : `Unlock AI Terminal (${durationMin}m)`}
            </button>
          </div>
        </form>
      )}

      {msg && <p style={{ color: 'var(--success)', fontSize: 13, marginBottom: 10 }}>{msg}</p>}
      {errMsg && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 10 }}>{errMsg}</p>}

      <div style={{ marginTop: 18 }}>
        <div style={{ fontWeight: 500, fontSize: 13, marginBottom: 6 }}>MCP Endpoint Config (create a <code>mcp</code> token under Integrations first)</div>
        <pre style={{ fontSize: 11.5, padding: 12, margin: 0 }}>{mcpClientSnippet}</pre>
      </div>

      <div style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid var(--border)' }}>
        <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 10 }}>Recent MCP Audit Log</div>
        {(data?.audit ?? []).length === 0 && (
          <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No MCP calls recorded yet.</p>
        )}
        {(data?.audit ?? []).map(item => (
          <div key={item.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)', fontSize: 12.5 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <div>
                <strong>{item.tool_name}</strong>{' '}
                <span className={`badge ${item.decision === 'allowed' ? 'badge-ok' : 'badge-stopped'}`}>
                  {item.decision}
                </span>
                {item.exit_code !== null && <span style={{ color: 'var(--text-muted)' }}> · exit {item.exit_code}</span>}
              </div>
              <span style={{ color: 'var(--text-muted)' }}>{when(item.created_at)}</span>
            </div>
            <div style={{ color: 'var(--text-muted)', marginTop: 4, wordBreak: 'break-all' }}>{item.arguments_json}</div>
            {item.output_preview && (
              <pre style={{ fontSize: 11, padding: 8, marginTop: 6, maxHeight: 110, overflow: 'auto' }}>{item.output_preview}</pre>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const settingsTabs = [
  { to: '/settings/server',        label: 'Server' },
  { to: '/settings/ai',            label: 'AI Provider' },
  { to: '/settings/notifications', label: 'Notifications' },
  { to: '/settings/retention',     label: 'Retention' },
  { to: '/settings/integrations',  label: 'Integrations' },
  { to: '/settings/companion',     label: 'Companion' },
  { to: '/settings/mcp',           label: 'MCP Terminal' },
];

export function Settings() {
  return (
    <>
      <TopBar title="Settings" />
      <div className="page">
        <div className="flex gap-2 mb-4" style={{ flexWrap: 'wrap' }}>
          {settingsTabs.map(t => (
            <NavLink key={t.to} to={t.to} className={({ isActive }) => isActive ? 'btn-primary' : 'btn-ghost'} style={{ fontSize: 13 }}>
              {t.label}
            </NavLink>
          ))}
        </div>
        <Routes>
          <Route path="server"        element={<ServerConfig />} />
          <Route path="ai"            element={<AIConfig />} />
          <Route path="notifications" element={<NotificationConfig />} />
          <Route path="retention"     element={<RetentionConfig />} />
          <Route path="integrations"  element={<IntegrationsConfig />} />
          <Route path="companion"     element={<CompanionConfig />} />
          <Route path="mcp"           element={<McpTerminalConfig />} />
          <Route path="*"             element={<ServerConfig />} />
        </Routes>
      </div>
    </>
  );
}
