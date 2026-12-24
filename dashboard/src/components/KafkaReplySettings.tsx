import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.ts';
import { HelpTooltip } from './HelpTooltip.tsx';
import { XIcon } from './Icons.tsx';

interface KafkaReplyPublicSettings {
  enabled: boolean;
  brokers: string;
  client_id: string;
  ssl: boolean;
  sasl_mechanism: '' | 'plain' | 'scram-sha-256' | 'scram-sha-512';
  sasl_username: string;
  has_password: boolean;
}

interface KafkaReplySettingsState {
  settings: KafkaReplyPublicSettings;
  defaults: KafkaReplyPublicSettings;
  is_customized: boolean;
  source: 'settings' | 'env' | 'off';
  publishing: boolean;
  updated_at: string | null;
}

interface KafkaReplySettingsProps {
  readOnly?: boolean;
}

export function KafkaReplySettings({ readOnly = false }: KafkaReplySettingsProps) {
  const [form, setForm] = useState<KafkaReplyPublicSettings | null>(null);
  const [savedForm, setSavedForm] = useState<KafkaReplyPublicSettings | null>(null);
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [isCustomized, setIsCustomized] = useState(false);
  const [source, setSource] = useState<'settings' | 'env' | 'off'>('off');
  const [publishing, setPublishing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const applyResponse = (res: KafkaReplySettingsState) => {
    setForm(res.settings);
    setSavedForm(res.settings);
    setIsCustomized(res.is_customized);
    setSource(res.source);
    setPublishing(res.publishing);
    setUpdatedAt(res.updated_at);
    setPassword('');
    setClearPassword(false);
  };

  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        applyResponse((await api.getKafkaReplySettings()) as KafkaReplySettingsState);
      } catch (err: any) {
        setFeedback({ type: 'error', message: err.message || 'Failed to load Kafka reply settings.' });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const isDirty = useMemo(() => {
    if (!form || !savedForm) return false;
    return JSON.stringify(form) !== JSON.stringify(savedForm) || password.length > 0 || clearPassword;
  }, [form, savedForm, password, clearPassword]);

  const payload = () => {
    if (!form) return {};
    return {
      enabled: form.enabled,
      brokers: form.brokers,
      client_id: form.client_id,
      ssl: form.ssl,
      sasl_mechanism: form.sasl_mechanism,
      sasl_username: form.sasl_username,
      ...(clearPassword ? { clear_password: true } : {}),
      ...(password ? { sasl_password: password } : {}),
    };
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form || readOnly) return;
    try {
      setSaving(true);
      setFeedback(null);
      applyResponse((await api.saveKafkaReplySettings(payload())) as KafkaReplySettingsState);
      setFeedback({
        type: 'success',
        message: 'Kafka reply settings saved. Workers reconnect without a restart.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save Kafka reply settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (readOnly) return;
    if (!window.confirm('Reset Kafka reply settings to the ENV defaults?')) return;
    try {
      setResetting(true);
      setFeedback(null);
      applyResponse((await api.resetKafkaReplySettings()) as KafkaReplySettingsState);
      setFeedback({
        type: 'success',
        message: 'Kafka reply settings reverted to ENV defaults.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset Kafka reply settings.' });
    } finally {
      setResetting(false);
    }
  };

  const handleTest = async () => {
    if (!form) return;
    try {
      setTesting(true);
      setFeedback(null);
      const res = (await api.testKafkaReplySettings(payload())) as {
        ok: boolean;
        duration_ms: number;
        topic_count: number | null;
        error: string | null;
      };
      const topics =
        res.topic_count == null ? '' : ` ${res.topic_count} topic${res.topic_count === 1 ? '' : 's'} visible.`;
      setFeedback({
        type: 'success',
        message: `Connected in ${res.duration_ms}ms.${topics}`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Kafka connection test failed.' });
    } finally {
      setTesting(false);
    }
  };

  if (loading || !form) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading Kafka reply settings...</div>;
  }

  const sourceLabel =
    source === 'settings' ? 'Dashboard' : source === 'env' ? 'ENV defaults' : 'Off';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '880px' }}>
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <form onSubmit={handleSave} className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Kafka reply publishing</h2>
            <p className="card-subtitle">
              Publish each endpoint’s final HTTP response to Kafka. ENV values are the starting defaults. Saved changes apply live.
            </p>
          </div>
          <span className={`badge ${publishing ? 'badge-success' : 'badge-neutral'}`}>
            {publishing ? `On · ${sourceLabel}` : 'Off'}
          </span>
        </div>

        <div className="card-body" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={form.enabled}
              disabled={readOnly}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            Enable reply publishing
          </label>

          <div className="field">
            <div className="setting-row-head">
              <span className="setting-label-group">
                <label htmlFor="kafka-brokers" className="field-label">Brokers</label>
                <HelpTooltip
                  text="Comma-separated host:port list. This connection is separate from the Kafka bridge."
                  defaultValue="unset"
                  range="1–20 brokers"
                />
              </span>
            </div>
            <input
              id="kafka-brokers"
              className="input mono"
              placeholder="kafka:19092, kafka-b:19092"
              value={form.brokers}
              disabled={readOnly}
              onChange={(e) => setForm({ ...form, brokers: e.target.value })}
            />
          </div>

          <div className="form-grid-2" style={{ gap: '16px' }}>
            <div className="field">
              <label htmlFor="kafka-client-id" className="field-label">Client ID</label>
              <input
                id="kafka-client-id"
                className="input mono"
                value={form.client_id}
                disabled={readOnly}
                onChange={(e) => setForm({ ...form, client_id: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label">TLS</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '13px' }}>
                <input
                  type="checkbox"
                  checked={form.ssl}
                  disabled={readOnly}
                  onChange={(e) => setForm({ ...form, ssl: e.target.checked })}
                />
                Use TLS
              </label>
            </div>
          </div>

          <div className="form-grid-2" style={{ gap: '16px' }}>
            <div className="field">
              <label htmlFor="kafka-sasl-mechanism" className="field-label">SASL mechanism</label>
              <select
                id="kafka-sasl-mechanism"
                className="input"
                value={form.sasl_mechanism}
                disabled={readOnly}
                onChange={(e) =>
                  setForm({
                    ...form,
                    sasl_mechanism: e.target.value as KafkaReplyPublicSettings['sasl_mechanism'],
                  })
                }
              >
                <option value="">None</option>
                <option value="plain">plain</option>
                <option value="scram-sha-256">scram-sha-256</option>
                <option value="scram-sha-512">scram-sha-512</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="kafka-sasl-username" className="field-label">SASL username</label>
              <input
                id="kafka-sasl-username"
                className="input mono"
                value={form.sasl_username}
                disabled={readOnly || !form.sasl_mechanism}
                onChange={(e) => setForm({ ...form, sasl_username: e.target.value })}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="kafka-sasl-password" className="field-label">SASL password</label>
            <input
              id="kafka-sasl-password"
              type="password"
              className="input"
              autoComplete="new-password"
              placeholder={form.has_password && !clearPassword ? '•••• (leave blank to keep)' : 'Optional'}
              value={password}
              disabled={readOnly || !form.sasl_mechanism || clearPassword}
              onChange={(e) => setPassword(e.target.value)}
            />
            {form.has_password && !readOnly && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '12.5px' }}>
                <input
                  type="checkbox"
                  checked={clearPassword}
                  onChange={(e) => {
                    setClearPassword(e.target.checked);
                    if (e.target.checked) setPassword('');
                  }}
                />
                Clear stored password
              </label>
            )}
          </div>
        </div>

        <div className="card-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {isDirty ? (
              <span className="card-footer-warning">Unsaved changes</span>
            ) : updatedAt ? (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Last saved {new Date(updatedAt.includes('T') ? updatedAt : `${updatedAt}Z`).toLocaleTimeString()}
              </span>
            ) : (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Applied live without restart</span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleTest}
              disabled={testing || saving || resetting}
            >
              {testing ? 'Testing...' : 'Test connection'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleReset}
              disabled={readOnly || saving || resetting || !isCustomized}
            >
              {resetting ? 'Resetting...' : 'Reset to ENV'}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={readOnly || saving || resetting}>
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
