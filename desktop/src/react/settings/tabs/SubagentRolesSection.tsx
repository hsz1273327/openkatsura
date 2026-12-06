import { useCallback, useEffect, useState } from 'react';
import { hanaFetch } from '../api';
import { t } from '../helpers';
import { SettingsSection } from '../components/SettingsSection';
import { Button, Toggle } from '@/ui';
import { useSettingsStore } from '../store';
import styles from '../Settings.module.css';

export type RoleAccess = 'read' | 'write';
export type RoleAnchorStrategy =
  | 'parallel'
  | 'git-repo'
  | 'git-worktree'
  | 'directory'
  | 'singleton'
  | 'profile';

export interface SubagentRoleProfileDto {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  access: RoleAccess;
  toolFilter: string[] | null;
  builtinFilter: string[] | null;
  anchorStrategy: RoleAnchorStrategy;
  backend:
    | { type: 'builtin'; model?: string }
    | { type: 'cli'; driverId: string };
  builtin: boolean;
  enabled: boolean;
}

export interface SubagentBackendDescriptorDto {
  id: string;
  type: 'builtin' | 'cli';
  driverId: string | null;
  name: string;
  description?: string;
  pluginId: string | null;
  command?: string;
  outputParser?: string;
  hasHealthCheck?: boolean;
}

export interface HeadlessCliProbeDto {
  driverId: string;
  command: string;
  available: boolean;
  version?: string | null;
  error?: string | null;
  latencyMs: number;
}

export interface AnchorQueueBucketDto {
  anchorKey: string;
  policy: string;
  maxConcurrency: number;
  activeCount: number;
  queueLength: number;
  holders: Array<{ taskId: string; role: string | null; label: string | null }>;
  waiters: Array<{ taskId: string; role: string | null; label: string | null }>;
}

export interface AnchorQueueSnapshotDto {
  anchors: Record<string, AnchorQueueBucketDto>;
  totalActive: number;
  totalQueued: number;
  disposed: boolean;
}

interface RoleDraft {
  isNew: boolean;
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  access: RoleAccess;
  anchorStrategy: RoleAnchorStrategy;
  backendType: 'builtin' | 'cli';
  model: string;
  driverId: string;
  enabled: boolean;
}

const ANCHOR_STRATEGIES: RoleAnchorStrategy[] = [
  'parallel',
  'git-repo',
  'git-worktree',
  'directory',
  'singleton',
  'profile',
];

function emptyDraft(): RoleDraft {
  return {
    isNew: true,
    id: '',
    name: '',
    description: '',
    systemPrompt: '',
    access: 'read',
    anchorStrategy: 'parallel',
    backendType: 'builtin',
    model: '',
    driverId: '',
    enabled: true,
  };
}

function draftFromRole(role: SubagentRoleProfileDto): RoleDraft {
  return {
    isNew: false,
    id: role.id,
    name: role.name,
    description: role.description || '',
    systemPrompt: role.systemPrompt,
    access: role.access,
    anchorStrategy: role.anchorStrategy,
    backendType: role.backend.type,
    model: role.backend.type === 'builtin' ? (role.backend.model || '') : '',
    driverId: role.backend.type === 'cli' ? role.backend.driverId : '',
    enabled: role.enabled,
  };
}

export function SubagentRolesSection() {
  const [roles, setRoles] = useState<SubagentRoleProfileDto[]>([]);
  const [backends, setBackends] = useState<SubagentBackendDescriptorDto[]>([]);
  const [probes, setProbes] = useState<Record<string, HeadlessCliProbeDto>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [queues, setQueues] = useState<AnchorQueueSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<RoleDraft | null>(null);
  const showToast = useSettingsStore((state) => state.showToast);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [rolesOutcome, queuesOutcome, backendsOutcome] = await Promise.allSettled([
        hanaFetch('/api/preferences/subagent-roles'),
        hanaFetch('/api/preferences/subagent-roles/queues'),
        hanaFetch('/api/subagent-backends'),
      ]);
      if (rolesOutcome.status === 'fulfilled') {
        const rolesBody = await rolesOutcome.value.json();
        setRoles(Array.isArray(rolesBody?.roles) ? rolesBody.roles : []);
      }
      if (queuesOutcome.status === 'fulfilled') {
        const queuesBody = await queuesOutcome.value.json();
        setQueues(queuesBody?.queues ?? null);
      }
      if (backendsOutcome.status === 'fulfilled') {
        const backendsBody = await backendsOutcome.value.json();
        setBackends(Array.isArray(backendsBody?.backends) ? backendsBody.backends : []);
      }
    } catch (err) {
      console.warn('[subagent-roles] load failed:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const refreshQueues = useCallback(async () => {
    try {
      const res = await hanaFetch('/api/preferences/subagent-roles/queues');
      const body = await res.json();
      setQueues(body?.queues ?? null);
    } catch (err) {
      console.warn('[subagent-roles] refresh queues failed:', err);
    }
  }, []);

  const refreshBackends = useCallback(async () => {
    try {
      const res = await hanaFetch('/api/subagent-backends');
      const body = await res.json();
      setBackends(Array.isArray(body?.backends) ? body.backends : []);
    } catch (err) {
      console.warn('[subagent-roles] refresh backends failed:', err);
    }
  }, []);

  const handleProbeDriver = useCallback(async (driverId: string) => {
    setProbingIds((prev) => ({ ...prev, [driverId]: true }));
    try {
      const res = await hanaFetch(`/api/subagent-backends/${encodeURIComponent(driverId)}/probe`, {
        method: 'POST',
      });
      const body = await res.json();
      if (res.ok && body?.probe) {
        setProbes((prev) => ({ ...prev, [driverId]: body.probe as HeadlessCliProbeDto }));
      } else {
        showToast(body?.error || t('settings.subagentRoles.probeUnavailable'), 'error');
      }
    } catch (err) {
      console.warn('[subagent-roles] probe failed:', err);
      showToast(t('settings.subagentRoles.probeUnavailable'), 'error');
    } finally {
      setProbingIds((prev) => {
        const next = { ...prev };
        delete next[driverId];
        return next;
      });
    }
  }, [showToast]);

  const cliBackends = backends.filter((b) => b.type === 'cli' && b.driverId);

  const handleSaveDraft = useCallback(async () => {
    if (!draft) return;
    const trimmedId = draft.id.trim();
    const trimmedName = draft.name.trim();
    const trimmedPrompt = draft.systemPrompt.trim();
    if (!trimmedId || !trimmedName || !trimmedPrompt) {
      showToast(t('settings.subagentRoles.validationRequired'), 'error');
      return;
    }
    const trimmedDriverId = draft.driverId.trim();
    if (draft.backendType === 'cli' && !trimmedDriverId) {
      showToast(t('settings.subagentRoles.validationCliDriverRequired'), 'error');
      return;
    }
    setSaving(true);
    try {
      const trimmedModel = draft.model.trim();
      const backend = draft.backendType === 'cli'
        ? { type: 'cli' as const, driverId: trimmedDriverId }
        : (trimmedModel ? { type: 'builtin' as const, model: trimmedModel } : { type: 'builtin' as const });

      const payload = {
        id: trimmedId,
        name: trimmedName,
        description: draft.description.trim(),
        systemPrompt: trimmedPrompt,
        access: draft.access,
        anchorStrategy: draft.anchorStrategy,
        backend,
        enabled: draft.enabled,
      };
      const url = draft.isNew
        ? '/api/preferences/subagent-roles'
        : `/api/preferences/subagent-roles/${encodeURIComponent(trimmedId)}`;
      const res = await hanaFetch(url, {
        method: draft.isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      if (!res.ok) {
        showToast(body?.error || t('settings.subagentRoles.saveFailed'), 'error');
        return;
      }
      if (Array.isArray(body?.roles)) setRoles(body.roles);
      setDraft(null);
      showToast(t('settings.autoSaved'), 'success');
    } catch (err) {
      console.warn('[subagent-roles] save failed:', err);
      showToast(t('settings.subagentRoles.saveFailed'), 'error');
    } finally {
      setSaving(false);
    }
  }, [draft, showToast]);

  const handleDeleteOrReset = useCallback(async (role: SubagentRoleProfileDto) => {
    setSaving(true);
    try {
      const res = role.builtin
        ? await hanaFetch('/api/preferences/subagent-roles/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: role.id }),
          })
        : await hanaFetch(`/api/preferences/subagent-roles/${encodeURIComponent(role.id)}`, {
            method: 'DELETE',
          });
      const body = await res.json();
      if (!res.ok) {
        showToast(body?.error || t('settings.subagentRoles.saveFailed'), 'error');
        return;
      }
      if (Array.isArray(body?.roles)) setRoles(body.roles);
      showToast(t('settings.autoSaved'), 'success');
    } catch (err) {
      console.warn('[subagent-roles] delete/reset failed:', err);
      showToast(t('settings.subagentRoles.saveFailed'), 'error');
    } finally {
      setSaving(false);
    }
  }, [showToast]);

  const handleResetAll = useCallback(async () => {
    setSaving(true);
    try {
      const res = await hanaFetch('/api/preferences/subagent-roles/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      if (res.ok && Array.isArray(body?.roles)) {
        setRoles(body.roles);
        setDraft(null);
        showToast(t('settings.autoSaved'), 'success');
      }
    } catch (err) {
      console.warn('[subagent-roles] reset all failed:', err);
    } finally {
      setSaving(false);
    }
  }, [showToast]);

  const anchorBuckets = queues ? Object.values(queues.anchors || {}) : [];

  return (
    <SettingsSection
      title={t('settings.subagentRoles.title')}
      description={t('settings.subagentRoles.description')}
    >
      <div className={styles['subagent-roles-toolbar']}>
        <Button
          size="sm"
          variant="secondary"
          disabled={saving}
          onClick={() => setDraft(emptyDraft())}
        >
          {t('settings.subagentRoles.addRole')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={handleResetAll}
        >
          {t('settings.subagentRoles.resetAll')}
        </Button>
      </div>

      {draft && (
        <div className={styles['subagent-role-editor']} data-testid="subagent-role-editor">
          <div className={styles['subagent-role-form-grid']}>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldId')}</span>
              <input
                className={styles['subagent-role-input']}
                value={draft.id}
                disabled={!draft.isNew}
                placeholder="e.g. reviewer"
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              />
            </label>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldName')}</span>
              <input
                className={styles['subagent-role-input']}
                value={draft.name}
                placeholder="e.g. Code Reviewer"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldAccess')}</span>
              <select
                className={styles['subagent-role-select']}
                value={draft.access}
                onChange={(e) => setDraft({ ...draft, access: e.target.value as RoleAccess })}
              >
                <option value="read">read</option>
                <option value="write">write</option>
              </select>
            </label>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldAnchorStrategy')}</span>
              <select
                className={styles['subagent-role-select']}
                value={draft.anchorStrategy}
                onChange={(e) => setDraft({ ...draft, anchorStrategy: e.target.value as RoleAnchorStrategy })}
              >
                {ANCHOR_STRATEGIES.map((strategy) => (
                  <option key={strategy} value={strategy}>{strategy}</option>
                ))}
              </select>
            </label>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldBackend')}</span>
              <select
                className={styles['subagent-role-select']}
                aria-label={t('settings.subagentRoles.fieldBackend')}
                value={draft.backendType}
                onChange={(e) => {
                  const nextType = e.target.value as 'builtin' | 'cli';
                  const defaultDriverId = draft.driverId || cliBackends[0]?.driverId || '';
                  setDraft({ ...draft, backendType: nextType, driverId: nextType === 'cli' ? defaultDriverId : draft.driverId });
                }}
              >
                <option value="builtin">{t('settings.subagentRoles.backendBuiltinOption')}</option>
                <option value="cli">{t('settings.subagentRoles.backendCliOption')}</option>
              </select>
            </label>
            {draft.backendType === 'builtin' ? (
              <label className={styles['subagent-role-field']}>
                <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldModel')}</span>
                <input
                  className={styles['subagent-role-input']}
                  value={draft.model}
                  placeholder="provider/model-id"
                  onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                />
              </label>
            ) : (
              <label className={styles['subagent-role-field']}>
                <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldCliDriver')}</span>
                <select
                  className={styles['subagent-role-select']}
                  aria-label={t('settings.subagentRoles.fieldCliDriver')}
                  value={draft.driverId}
                  onChange={(e) => setDraft({ ...draft, driverId: e.target.value })}
                >
                  {cliBackends.length === 0 && !draft.driverId ? (
                    <option value="">{t('settings.subagentRoles.noCliDrivers')}</option>
                  ) : null}
                  {draft.driverId && !cliBackends.some((b) => b.driverId === draft.driverId) ? (
                    <option value={draft.driverId}>{draft.driverId}</option>
                  ) : null}
                  {cliBackends.map((backend) => (
                    <option key={backend.id} value={backend.driverId || ''}>
                      {backend.name} ({backend.driverId})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldDescription')}</span>
              <input
                className={styles['subagent-role-input']}
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </label>
            <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldSystemPrompt')}</span>
              <textarea
                className={styles['subagent-role-textarea']}
                value={draft.systemPrompt}
                onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
              />
            </label>
          </div>
          <div className={styles['subagent-role-editor-footer']}>
            <label className={styles['subagent-role-title-group']}>
              <Toggle
                on={draft.enabled}
                onChange={(checked) => setDraft({ ...draft, enabled: checked })}
              />
              <span className={styles['subagent-role-label']}>{t('settings.subagentRoles.fieldEnabled')}</span>
            </label>
            <div className={styles['subagent-role-actions']}>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
                {t('settings.subagentRoles.cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={saving} onClick={handleSaveDraft}>
                {t('settings.subagentRoles.save')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className={styles['subagent-roles-list']}>
        {loading && roles.length === 0 ? (
          <div className={styles['subagent-queue-empty']}>{t('settings.subagentRoles.loading')}</div>
        ) : (
          roles.map((role) => (
            <div key={role.id} className={styles['subagent-role-card']} data-role-id={role.id}>
              <div className={styles['subagent-role-header']}>
                <div className={styles['subagent-role-title-group']}>
                  <span className={styles['subagent-role-name']}>{role.name}</span>
                  <span className={styles['subagent-role-id']}>{role.id}</span>
                  <div className={styles['subagent-role-badges']}>
                    <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                      {role.access}
                    </span>
                    <span className={styles['subagent-role-badge']}>{role.anchorStrategy}</span>
                    <span className={styles['subagent-role-badge']}>
                      {role.backend.type === 'cli'
                        ? `cli:${role.backend.driverId}`
                        : (role.backend.model ? `pi:${role.backend.model}` : 'pi:builtin')}
                    </span>
                    <span className={styles['subagent-role-badge']}>
                      {role.builtin ? t('settings.subagentRoles.builtinBadge') : t('settings.subagentRoles.customBadge')}
                    </span>
                  </div>
                </div>
                <div className={styles['subagent-role-actions']}>
                  <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(draftFromRole(role))}>
                    {t('settings.subagentRoles.edit')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={saving} onClick={() => handleDeleteOrReset(role)}>
                    {role.builtin ? t('settings.subagentRoles.reset') : t('settings.subagentRoles.delete')}
                  </Button>
                </div>
              </div>
              {role.description && (
                <div className={styles['subagent-role-desc']}>{role.description}</div>
              )}
            </div>
          ))
        )}
      </div>

      <div className={styles['subagent-queue-summary']}>
        <span>
          {t('settings.subagentRoles.backendsSummary', { count: String(backends.length) })}
        </span>
        <Button size="sm" variant="ghost" onClick={refreshBackends}>
          {t('settings.subagentRoles.refreshBackends')}
        </Button>
      </div>
      <div className={styles['subagent-roles-list']} data-testid="subagent-backends-list">
        {backends.map((backend) => {
          const driverId = backend.driverId;
          const probe = driverId ? probes[driverId] : undefined;
          return (
            <div key={backend.id} className={styles['subagent-queue-row']} data-backend-id={backend.id}>
              <div className={styles['subagent-role-title-group']}>
                <span className={styles['subagent-role-name']}>{backend.name}</span>
                <span className={styles['subagent-role-id']}>{backend.driverId || backend.id}</span>
                {backend.type === 'builtin' ? (
                  <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                    {t('settings.subagentRoles.backendDefaultBadge')}
                  </span>
                ) : (
                  <>
                    {backend.pluginId ? (
                      <span className={styles['subagent-role-badge']}>
                        {t('settings.subagentRoles.backendPluginBadge', { pluginId: backend.pluginId })}
                      </span>
                    ) : null}
                    {probe ? (
                      <span
                        className={
                          probe.available
                            ? `${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`
                            : styles['subagent-role-badge']
                        }
                      >
                        {probe.available
                          ? `${t('settings.subagentRoles.probeAvailable')}${probe.version ? ` · ${probe.version}` : ''}`
                          : `${t('settings.subagentRoles.probeUnavailable')}${probe.error ? ` · ${probe.error}` : ''}`}
                      </span>
                    ) : null}
                  </>
                )}
              </div>
              {backend.type === 'cli' && driverId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={Boolean(probingIds[driverId])}
                  onClick={() => handleProbeDriver(driverId)}
                >
                  {probingIds[driverId]
                    ? t('settings.subagentRoles.probingDriver')
                    : t('settings.subagentRoles.probeDriver')}
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className={styles['subagent-queue-summary']}>
        <span>
          {t('settings.subagentRoles.queueSummary', {
            active: String(queues?.totalActive ?? 0),
            waiting: String(queues?.totalQueued ?? 0),
          })}
        </span>
        <Button size="sm" variant="ghost" onClick={refreshQueues}>
          {t('settings.subagentRoles.refreshQueues')}
        </Button>
      </div>
      {anchorBuckets.length === 0 ? (
        <div className={styles['subagent-queue-empty']}>{t('settings.subagentRoles.queueEmpty')}</div>
      ) : (
        <div className={styles['subagent-roles-list']}>
          {anchorBuckets.map((bucket) => (
            <div key={bucket.anchorKey} className={styles['subagent-queue-row']} data-anchor-key={bucket.anchorKey}>
              <span className={styles['subagent-queue-anchor']}>{bucket.anchorKey}</span>
              <div className={styles['subagent-queue-counts']}>
                <span className={styles['subagent-role-badge']}>{bucket.policy}</span>
                <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                  {t('settings.subagentRoles.queueActive', { count: String(bucket.activeCount) })}
                </span>
                <span className={styles['subagent-role-badge']}>
                  {t('settings.subagentRoles.queueWaiting', { count: String(bucket.queueLength) })}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
