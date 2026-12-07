import { useCallback, useEffect, useState } from 'react';
import { hanaFetch } from '../api';
import { t } from '../helpers';
import { SettingsSection } from '../components/SettingsSection';
import { Button, Toggle } from '@/ui';
import { useSettingsStore } from '../store';
import styles from '../Settings.module.css';

export interface WorkTrackerAdapterDto {
  id: string;
  name: string;
  description?: string;
  pluginId?: string | null;
  builtin?: boolean;
  capabilities?: {
    milestones?: boolean;
    artifacts?: boolean;
    webhooks?: boolean;
  };
}

export interface WorkTrackerBindingDto {
  id: string;
  adapterId: string;
  projectKey: string;
  displayName?: string;
  config?: Record<string, unknown>;
  hasCredentials?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkTrackerMilestoneDto {
  id: string;
  number: number;
  title: string;
  description?: string;
  state: 'open' | 'closed';
  openIssues: number;
  closedIssues: number;
  dueOn?: string | null;
  url?: string;
}

export interface WorkTrackerIssueDto {
  id: string;
  number: number;
  title: string;
  body?: string;
  state: 'open' | 'closed';
  labels: string[];
  milestone?: { id: string; number?: number; title: string } | null;
  assignees?: string[];
  url?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DispatcherStatusDto {
  paused: boolean;
  pausedBindings: string[];
  activeRuns: number;
  totalRuns: number;
}

export interface DispatchRunDto {
  runId: string;
  bindingId: string;
  adapterId: string;
  issueId: string;
  issueNumber: number;
  issueTitle: string;
  roleId: string;
  backendId: string;
  anchorKey: string;
  trigger: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  attempts: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
  artifactsCount: number;
}

export interface GitRepositoryInfoDto {
  isGitRepo: boolean;
  repoPath: string;
  repoRoot: string | null;
  branch: string | null;
  headCommit: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  remoteUrl: string | null;
}

export interface GitWorktreeEntryDto {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  isMain: boolean;
  anchorKey: string;
}

export interface GitDiffResultDto {
  repoRoot: string;
  stat: string;
  patch: string;
  truncated: boolean;
  files: Array<{ status: string; path: string }>;
}

export interface GitPrStatusDto {
  available: boolean;
  reason?: string;
  pr?: {
    number: number;
    title: string;
    state: string;
    url: string;
    checksSummary?: { total: number; passed: number; failed: number; pending: number };
  } | null;
}

type WorkbenchTab = 'issues' | 'runs' | 'git';

interface BindingDraft {
  adapterId: string;
  displayName: string;
  projectKey: string;
  owner: string;
  repo: string;
  baseUrl: string;
  token: string;
  worktreeIsolation: boolean;
}

interface IssueDraft {
  title: string;
  body: string;
  labels: string;
}

function emptyBindingDraft(defaultAdapterId = 'local'): BindingDraft {
  return {
    adapterId: defaultAdapterId,
    displayName: '',
    projectKey: '',
    owner: '',
    repo: '',
    baseUrl: '',
    token: '',
    worktreeIsolation: false,
  };
}

function emptyIssueDraft(): IssueDraft {
  return {
    title: '',
    body: '',
    labels: 'agent:ready',
  };
}

export function EngineeringWorkbenchSection() {
  const showToast = useSettingsStore((s) => s.showToast);

  const [adapters, setAdapters] = useState<WorkTrackerAdapterDto[]>([]);
  const [bindings, setBindings] = useState<WorkTrackerBindingDto[]>([]);
  const [selectedBindingId, setSelectedBindingId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('issues');

  const [dispatcherStatus, setDispatcherStatus] = useState<DispatcherStatusDto | null>(null);
  const [runs, setRuns] = useState<DispatchRunDto[]>([]);

  const [milestones, setMilestones] = useState<WorkTrackerMilestoneDto[]>([]);
  const [issues, setIssues] = useState<WorkTrackerIssueDto[]>([]);
  const [issueStateFilter, setIssueStateFilter] = useState<'open' | 'closed' | 'all'>('open');

  const [gitInfo, setGitInfo] = useState<GitRepositoryInfoDto | null>(null);
  const [worktrees, setWorktrees] = useState<GitWorktreeEntryDto[]>([]);
  const [gitDiff, setGitDiff] = useState<GitDiffResultDto | null>(null);
  const [prStatus, setPrStatus] = useState<GitPrStatusDto | null>(null);
  const [worktreeTaskId, setWorktreeTaskId] = useState('');
  const [worktreeBranch, setWorktreeBranch] = useState('');

  const [bindingDraft, setBindingDraft] = useState<BindingDraft | null>(null);
  const [issueDraft, setIssueDraft] = useState<IssueDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const selectedBinding = bindings.find((b) => b.id === selectedBindingId) || null;

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const [adaptersRes, bindingsRes, statusRes, runsRes] = await Promise.allSettled([
        hanaFetch('/api/work-trackers/adapters'),
        hanaFetch('/api/work-trackers/bindings'),
        hanaFetch('/api/work-trackers/dispatcher/status'),
        hanaFetch('/api/work-trackers/dispatcher/runs?limit=20'),
      ]);

      if (adaptersRes.status === 'fulfilled' && adaptersRes.value.ok) {
        const data = await adaptersRes.value.json();
        setAdapters(Array.isArray(data?.adapters) ? data.adapters : []);
      }
      if (bindingsRes.status === 'fulfilled' && bindingsRes.value.ok) {
        const data = await bindingsRes.value.json();
        const nextBindings: WorkTrackerBindingDto[] = Array.isArray(data?.bindings) ? data.bindings : [];
        setBindings(nextBindings);
        setSelectedBindingId((prev) => {
          if (prev && nextBindings.some((b) => b.id === prev)) return prev;
          return nextBindings[0]?.id || null;
        });
      }
      if (statusRes.status === 'fulfilled' && statusRes.value.ok) {
        const data = await statusRes.value.json();
        if (data && typeof data.paused === 'boolean') {
          setDispatcherStatus(data as DispatcherStatusDto);
        }
      }
      if (runsRes.status === 'fulfilled' && runsRes.value.ok) {
        const data = await runsRes.value.json();
        setRuns(Array.isArray(data?.runs) ? data.runs : []);
      }
    } catch (err) {
      console.warn('[workbench] overview load failed:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTrackerData = useCallback(async (bindingId: string, stateFilter: 'open' | 'closed' | 'all') => {
    try {
      const [issuesRes, milestonesRes] = await Promise.allSettled([
        hanaFetch(`/api/work-trackers/bindings/${encodeURIComponent(bindingId)}/issues?state=${stateFilter}`),
        hanaFetch(`/api/work-trackers/bindings/${encodeURIComponent(bindingId)}/milestones?state=all`),
      ]);
      if (issuesRes.status === 'fulfilled' && issuesRes.value.ok) {
        const data = await issuesRes.value.json();
        setIssues(Array.isArray(data?.issues) ? data.issues : []);
      } else {
        setIssues([]);
      }
      if (milestonesRes.status === 'fulfilled' && milestonesRes.value.ok) {
        const data = await milestonesRes.value.json();
        setMilestones(Array.isArray(data?.milestones) ? data.milestones : []);
      } else {
        setMilestones([]);
      }
    } catch (err) {
      console.warn('[workbench] loadTrackerData failed:', err);
    }
  }, []);

  const loadGitData = useCallback(async (repoPath: string) => {
    const trimmed = repoPath.trim();
    if (!trimmed) {
      setGitInfo(null);
      setWorktrees([]);
      setGitDiff(null);
      setPrStatus(null);
      return;
    }
    const q = encodeURIComponent(trimmed);
    try {
      const [inspectRes, wtRes, diffRes, prRes] = await Promise.allSettled([
        hanaFetch(`/api/git/inspect?repoPath=${q}`),
        hanaFetch(`/api/git/worktrees?repoPath=${q}`),
        hanaFetch(`/api/git/diff?repoPath=${q}`),
        hanaFetch(`/api/git/pr-status?repoPath=${q}`),
      ]);

      if (inspectRes.status === 'fulfilled' && inspectRes.value.ok) {
        const data = await inspectRes.value.json();
        setGitInfo(data as GitRepositoryInfoDto);
      } else {
        setGitInfo(null);
      }
      if (wtRes.status === 'fulfilled' && wtRes.value.ok) {
        const data = await wtRes.value.json();
        setWorktrees(Array.isArray(data?.worktrees) ? data.worktrees : []);
      } else {
        setWorktrees([]);
      }
      if (diffRes.status === 'fulfilled' && diffRes.value.ok) {
        const data = await diffRes.value.json();
        setGitDiff(data as GitDiffResultDto);
      } else {
        setGitDiff(null);
      }
      if (prRes.status === 'fulfilled' && prRes.value.ok) {
        const data = await prRes.value.json();
        setPrStatus(data as GitPrStatusDto);
      } else {
        setPrStatus(null);
      }
    } catch (err) {
      console.warn('[workbench] loadGitData failed:', err);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!selectedBindingId) {
      setIssues([]);
      setMilestones([]);
      return;
    }
    void loadTrackerData(selectedBindingId, issueStateFilter);
  }, [selectedBindingId, issueStateFilter, loadTrackerData]);

  useEffect(() => {
    if (activeTab !== 'git' || !selectedBinding) return;
    void loadGitData(selectedBinding.projectKey);
  }, [activeTab, selectedBinding, loadGitData]);

  const handleCreateBinding = async () => {
    if (!bindingDraft) return;
    if (!bindingDraft.projectKey.trim()) {
      showToast(t('settings.workbench.projectKeyRequired'), 'error');
      return;
    }
    setBusy(true);
    try {
      const config: Record<string, unknown> = {
        worktreeIsolation: bindingDraft.worktreeIsolation,
      };
      if (bindingDraft.owner.trim()) config.owner = bindingDraft.owner.trim();
      if (bindingDraft.repo.trim()) config.repo = bindingDraft.repo.trim();
      if (bindingDraft.baseUrl.trim()) config.baseUrl = bindingDraft.baseUrl.trim();

      const payload: Record<string, unknown> = {
        adapterId: bindingDraft.adapterId,
        projectKey: bindingDraft.projectKey.trim(),
        displayName: bindingDraft.displayName.trim() || bindingDraft.projectKey.trim(),
        config,
      };
      if (bindingDraft.token.trim()) {
        payload.credentials = { token: bindingDraft.token.trim() };
      }

      const res = await hanaFetch('/api/work-trackers/bindings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      setBindingDraft(null);
      showToast(t('settings.workbench.bindingCreated'), 'success');
      await loadOverview();
      if (data.binding?.id) {
        setSelectedBindingId(data.binding.id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBinding = async (bindingId: string) => {
    setBusy(true);
    try {
      const res = await hanaFetch(`/api/work-trackers/bindings/${encodeURIComponent(bindingId)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      showToast(t('settings.workbench.bindingDeleted'), 'success');
      await loadOverview();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePollNow = async () => {
    setBusy(true);
    try {
      const res = await hanaFetch('/api/work-trackers/dispatcher/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selectedBindingId ? { bindingId: selectedBindingId } : {}),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      showToast(t('settings.workbench.polledToast', { count: String(data.count ?? 0) }), 'success');
      await loadOverview();
      if (selectedBindingId) {
        await loadTrackerData(selectedBindingId, issueStateFilter);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePause = async () => {
    if (!dispatcherStatus) return;
    setBusy(true);
    try {
      const endpoint = dispatcherStatus.paused
        ? '/api/work-trackers/dispatcher/resume'
        : '/api/work-trackers/dispatcher/pause';
      const res = await hanaFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      if (data.status) {
        setDispatcherStatus(data.status as DispatcherStatusDto);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateIssue = async () => {
    if (!selectedBindingId || !issueDraft) return;
    if (!issueDraft.title.trim()) {
      showToast(t('settings.workbench.issueTitleRequired'), 'error');
      return;
    }
    setBusy(true);
    try {
      const labels = issueDraft.labels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await hanaFetch(
        `/api/work-trackers/bindings/${encodeURIComponent(selectedBindingId)}/issues`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: issueDraft.title.trim(),
            body: issueDraft.body.trim(),
            labels,
          }),
        },
      );
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      setIssueDraft(null);
      showToast(t('settings.workbench.issueCreated'), 'success');
      await loadTrackerData(selectedBindingId, issueStateFilter);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchIssue = async (issueId: string) => {
    if (!selectedBindingId) return;
    setBusy(true);
    try {
      const res = await hanaFetch('/api/work-trackers/dispatcher/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bindingId: selectedBindingId, issueId }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      showToast(t('settings.workbench.dispatchedToast'), 'success');
      await loadOverview();
      await loadTrackerData(selectedBindingId, issueStateFilter);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWorktree = async () => {
    if (!selectedBinding || !worktreeTaskId.trim()) return;
    setBusy(true);
    try {
      const res = await hanaFetch('/api/git/worktrees', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: selectedBinding.projectKey,
          taskId: worktreeTaskId.trim(),
          ...(worktreeBranch.trim() ? { branchName: worktreeBranch.trim() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      setWorktreeTaskId('');
      setWorktreeBranch('');
      showToast(t('settings.workbench.worktreeCreated'), 'success');
      await loadGitData(selectedBinding.projectKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWorktree = async (worktreePath: string) => {
    if (!selectedBinding) return;
    setBusy(true);
    try {
      const res = await hanaFetch('/api/git/worktrees', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: selectedBinding.projectKey,
          worktreePath,
          force: false,
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t('settings.saveFailed'));
      }
      showToast(t('settings.workbench.worktreeRemoved'), 'success');
      await loadGitData(selectedBinding.projectKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title={t('settings.workbench.title')}
      description={t('settings.workbench.description')}
    >
      {/* ── Dispatcher Status & Global Toolbar ── */}
      <div className={styles['subagent-queue-summary']}>
        <div className={styles['subagent-role-title-group']}>
          <span className={styles['subagent-role-badge']}>
            {dispatcherStatus?.paused
              ? t('settings.workbench.dispatcherPaused')
              : t('settings.workbench.dispatcherActive')}
          </span>
          <span>
            {t('settings.workbench.dispatcherStats', {
              active: String(dispatcherStatus?.activeRuns ?? 0),
              total: String(dispatcherStatus?.totalRuns ?? runs.length),
            })}
          </span>
        </div>
        <div className={styles['subagent-role-actions']}>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => setBindingDraft(emptyBindingDraft(adapters[0]?.id || 'local'))}
          >
            {t('settings.workbench.addBinding')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={handlePollNow}>
            {t('settings.workbench.pollNow')}
          </Button>
          {dispatcherStatus && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={handleTogglePause}>
              {dispatcherStatus.paused
                ? t('settings.workbench.resumeDispatcher')
                : t('settings.workbench.pauseDispatcher')}
            </Button>
          )}
        </div>
      </div>

      {/* ── Create Binding Form ── */}
      {bindingDraft && (
        <div className={styles['subagent-role-editor']} data-testid="workbench-binding-editor">
          <div className={styles['subagent-role-form-grid']}>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldAdapter')}</span>
              <select
                className={styles['subagent-role-select']}
                aria-label={t('settings.workbench.fieldAdapter')}
                value={bindingDraft.adapterId}
                onChange={(e) => setBindingDraft({ ...bindingDraft, adapterId: e.target.value })}
              >
                {adapters.length === 0 ? (
                  <option value="local">local</option>
                ) : (
                  adapters.map((adapter) => (
                    <option key={adapter.id} value={adapter.id}>
                      {adapter.name} ({adapter.id})
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className={styles['subagent-role-field']}>
              <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldDisplayName')}</span>
              <input
                className={styles['subagent-role-input']}
                value={bindingDraft.displayName}
                placeholder={t('settings.workbench.placeholderDisplayName')}
                onChange={(e) => setBindingDraft({ ...bindingDraft, displayName: e.target.value })}
              />
            </label>
            <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
              <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldProjectKey')}</span>
              <input
                className={styles['subagent-role-input']}
                value={bindingDraft.projectKey}
                placeholder={t('settings.workbench.placeholderProjectKey')}
                onChange={(e) => setBindingDraft({ ...bindingDraft, projectKey: e.target.value })}
              />
            </label>
            {bindingDraft.adapterId !== 'local' && (
              <>
                <label className={styles['subagent-role-field']}>
                  <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldOwner')}</span>
                  <input
                    className={styles['subagent-role-input']}
                    value={bindingDraft.owner}
                    placeholder="org-or-user"
                    onChange={(e) => setBindingDraft({ ...bindingDraft, owner: e.target.value })}
                  />
                </label>
                <label className={styles['subagent-role-field']}>
                  <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldRepo')}</span>
                  <input
                    className={styles['subagent-role-input']}
                    value={bindingDraft.repo}
                    placeholder="repository-name"
                    onChange={(e) => setBindingDraft({ ...bindingDraft, repo: e.target.value })}
                  />
                </label>
                <label className={styles['subagent-role-field']}>
                  <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldBaseUrl')}</span>
                  <input
                    className={styles['subagent-role-input']}
                    value={bindingDraft.baseUrl}
                    placeholder="https://gitea.example.com"
                    onChange={(e) => setBindingDraft({ ...bindingDraft, baseUrl: e.target.value })}
                  />
                </label>
                <label className={styles['subagent-role-field']}>
                  <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldToken')}</span>
                  <input
                    type="password"
                    className={styles['subagent-role-input']}
                    value={bindingDraft.token}
                    placeholder="ghp_... / token"
                    onChange={(e) => setBindingDraft({ ...bindingDraft, token: e.target.value })}
                  />
                </label>
              </>
            )}
          </div>
          <div className={styles['subagent-role-editor-footer']}>
            <label className={styles['subagent-role-title-group']}>
              <Toggle
                on={bindingDraft.worktreeIsolation}
                onChange={(checked) => setBindingDraft({ ...bindingDraft, worktreeIsolation: checked })}
              />
              <span className={styles['subagent-role-label']}>{t('settings.workbench.fieldWorktreeIsolation')}</span>
            </label>
            <div className={styles['subagent-role-actions']}>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setBindingDraft(null)}>
                {t('settings.workbench.cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={handleCreateBinding}>
                {t('settings.workbench.save')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── Bound Trackers List ── */}
      <div className={styles['subagent-roles-list']} data-testid="workbench-bindings-list">
        {loading && bindings.length === 0 ? (
          <div className={styles['subagent-queue-empty']}>{t('settings.workbench.loading')}</div>
        ) : bindings.length === 0 ? (
          <div className={styles['subagent-queue-empty']}>{t('settings.workbench.noBindings')}</div>
        ) : (
          bindings.map((binding) => {
            const isSelected = binding.id === selectedBindingId;
            return (
              <div
                key={binding.id}
                className={`${styles['subagent-role-card']} ${isSelected ? styles['workbench-binding-card-active'] : ''}`}
                data-binding-id={binding.id}
              >
                <div className={styles['subagent-role-header']}>
                  <div className={styles['subagent-role-title-group']}>
                    <span className={styles['subagent-role-name']}>
                      {binding.displayName || binding.projectKey}
                    </span>
                    <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                      {binding.adapterId}
                    </span>
                    {binding.config?.worktreeIsolation === true && (
                      <span className={styles['subagent-role-badge']}>
                        {t('settings.workbench.worktreeBadge')}
                      </span>
                    )}
                    {binding.hasCredentials && (
                      <span className={styles['subagent-role-badge']}>
                        {t('settings.workbench.credentialsBadge')}
                      </span>
                    )}
                  </div>
                  <div className={styles['subagent-role-actions']}>
                    <Button
                      size="sm"
                      variant={isSelected ? 'primary' : 'secondary'}
                      onClick={() => setSelectedBindingId(binding.id)}
                    >
                      {isSelected ? t('settings.workbench.selected') : t('settings.workbench.inspect')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => handleDeleteBinding(binding.id)}
                    >
                      {t('settings.workbench.delete')}
                    </Button>
                  </div>
                </div>
                <div className={styles['subagent-role-id']}>{binding.projectKey}</div>
              </div>
            );
          })
        )}
      </div>

      {/* ── Selected Binding Detail Workbench ── */}
      {selectedBinding && (
        <div className={styles['workbench-detail']} data-testid="workbench-detail">
          <div className={styles['workbench-tab-bar']} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'issues'}
              className={`${styles['workbench-tab-btn']} ${activeTab === 'issues' ? styles['workbench-tab-btn-active'] : ''}`}
              onClick={() => setActiveTab('issues')}
            >
              {t('settings.workbench.tabIssues')} ({issues.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'runs'}
              className={`${styles['workbench-tab-btn']} ${activeTab === 'runs' ? styles['workbench-tab-btn-active'] : ''}`}
              onClick={() => setActiveTab('runs')}
            >
              {t('settings.workbench.tabRuns')} ({runs.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'git'}
              className={`${styles['workbench-tab-btn']} ${activeTab === 'git' ? styles['workbench-tab-btn-active'] : ''}`}
              onClick={() => setActiveTab('git')}
            >
              {t('settings.workbench.tabGit')}
            </button>
          </div>

          {/* ── Tab 1: Milestones & Issues ── */}
          {activeTab === 'issues' && (
            <div className={styles['subagent-roles-list']}>
              {milestones.length > 0 && (
                <div className={styles['workbench-meta-row']} data-testid="workbench-milestones">
                  <span className={styles['subagent-role-label']}>{t('settings.workbench.milestonesLabel')}</span>
                  {milestones.map((ms) => (
                    <span key={ms.id} className={styles['subagent-role-badge']}>
                      {ms.title} ({ms.closedIssues}/{ms.openIssues + ms.closedIssues})
                    </span>
                  ))}
                </div>
              )}

              <div className={styles['subagent-queue-summary']}>
                <select
                  className={styles['workbench-compact-select']}
                  aria-label={t('settings.workbench.issueStateFilter')}
                  value={issueStateFilter}
                  onChange={(e) => setIssueStateFilter(e.target.value as 'open' | 'closed' | 'all')}
                >
                  <option value="open">{t('settings.workbench.stateOpen')}</option>
                  <option value="closed">{t('settings.workbench.stateClosed')}</option>
                  <option value="all">{t('settings.workbench.stateAll')}</option>
                </select>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setIssueDraft(emptyIssueDraft())}
                >
                  {t('settings.workbench.newIssue')}
                </Button>
              </div>

              {issueDraft && (
                <div className={styles['subagent-role-editor']} data-testid="workbench-issue-editor">
                  <div className={styles['subagent-role-form-grid']}>
                    <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
                      <span className={styles['subagent-role-label']}>{t('settings.workbench.issueTitle')}</span>
                      <input
                        className={styles['subagent-role-input']}
                        value={issueDraft.title}
                        placeholder={t('settings.workbench.issueTitlePlaceholder')}
                        onChange={(e) => setIssueDraft({ ...issueDraft, title: e.target.value })}
                      />
                    </label>
                    <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
                      <span className={styles['subagent-role-label']}>{t('settings.workbench.issueLabels')}</span>
                      <input
                        className={styles['subagent-role-input']}
                        value={issueDraft.labels}
                        placeholder="agent:ready, role:coding"
                        onChange={(e) => setIssueDraft({ ...issueDraft, labels: e.target.value })}
                      />
                    </label>
                    <label className={`${styles['subagent-role-field']} ${styles['subagent-role-field-full']}`}>
                      <span className={styles['subagent-role-label']}>{t('settings.workbench.issueBody')}</span>
                      <textarea
                        className={styles['subagent-role-textarea']}
                        value={issueDraft.body}
                        onChange={(e) => setIssueDraft({ ...issueDraft, body: e.target.value })}
                      />
                    </label>
                  </div>
                  <div className={styles['subagent-role-editor-footer']}>
                    <span />
                    <div className={styles['subagent-role-actions']}>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setIssueDraft(null)}>
                        {t('settings.workbench.cancel')}
                      </Button>
                      <Button size="sm" variant="primary" disabled={busy} onClick={handleCreateIssue}>
                        {t('settings.workbench.createIssue')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {issues.length === 0 ? (
                <div className={styles['subagent-queue-empty']}>{t('settings.workbench.noIssues')}</div>
              ) : (
                issues.map((issue) => (
                  <div key={issue.id} className={styles['subagent-role-card']} data-issue-id={issue.id}>
                    <div className={styles['subagent-role-header']}>
                      <div className={styles['subagent-role-title-group']}>
                        <span className={styles['subagent-role-id']}>#{issue.number}</span>
                        <span className={styles['subagent-role-name']}>{issue.title}</span>
                        <span className={styles['subagent-role-badge']}>{issue.state}</span>
                        {issue.milestone && (
                          <span className={styles['subagent-role-badge']}>{issue.milestone.title}</span>
                        )}
                      </div>
                      <div className={styles['subagent-role-actions']}>
                        {issue.state === 'open' && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() => handleDispatchIssue(issue.id)}
                          >
                            {t('settings.workbench.dispatch')}
                          </Button>
                        )}
                      </div>
                    </div>
                    {issue.labels.length > 0 && (
                      <div className={styles['subagent-role-badges']}>
                        {issue.labels.map((label) => (
                          <span
                            key={label}
                            className={`${styles['subagent-role-badge']} ${label.startsWith('agent:') ? styles['subagent-role-badge-accent'] : ''}`}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {/* ── Tab 2: Dispatcher Runs & Artifact Summaries ── */}
          {activeTab === 'runs' && (
            <div className={styles['subagent-roles-list']} data-testid="workbench-runs-list">
              {runs.length === 0 ? (
                <div className={styles['subagent-queue-empty']}>{t('settings.workbench.noRuns')}</div>
              ) : (
                runs.map((run) => (
                  <div key={run.runId} className={styles['subagent-role-card']} data-run-id={run.runId}>
                    <div className={styles['subagent-role-header']}>
                      <div className={styles['subagent-role-title-group']}>
                        <span className={styles['subagent-role-id']}>#{run.issueNumber}</span>
                        <span className={styles['subagent-role-name']}>{run.issueTitle}</span>
                        <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                          {run.status}
                        </span>
                      </div>
                      <div className={styles['subagent-role-badges']}>
                        <span className={styles['subagent-role-badge']}>{run.roleId}</span>
                        <span className={styles['subagent-role-badge']}>{run.backendId}</span>
                        <span className={styles['subagent-role-badge']}>
                          {t('settings.workbench.artifactsCount', { count: String(run.artifactsCount) })}
                        </span>
                      </div>
                    </div>
                    <div className={styles['subagent-role-id']}>
                      {run.anchorKey} · {run.trigger}
                    </div>
                    {run.summary && <pre className={styles['workbench-diff-pre']}>{run.summary}</pre>}
                    {run.error && <div className={styles['subagent-role-desc']}>{run.error}</div>}
                  </div>
                ))
              )}
            </div>
          )}

          {/* ── Tab 3: Git Worktrees, Diff & PR Status ── */}
          {activeTab === 'git' && (
            <div className={styles['subagent-roles-list']} data-testid="workbench-git-panel">
              {gitInfo && gitInfo.isGitRepo ? (
                <>
                  <div className={styles['subagent-role-card']}>
                    <div className={styles['subagent-role-header']}>
                      <div className={styles['subagent-role-title-group']}>
                        <span className={styles['subagent-role-name']}>
                          {gitInfo.branch || t('settings.workbench.detachedHead')}
                        </span>
                        {gitInfo.headCommit && (
                          <span className={styles['subagent-role-id']}>{gitInfo.headCommit.slice(0, 8)}</span>
                        )}
                        <span className={`${styles['subagent-role-badge']} ${gitInfo.dirty ? styles['subagent-role-badge-accent'] : ''}`}>
                          {gitInfo.dirty ? t('settings.workbench.gitDirty') : t('settings.workbench.gitClean')}
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => loadGitData(selectedBinding.projectKey)}
                      >
                        {t('settings.workbench.refresh')}
                      </Button>
                    </div>
                    {prStatus?.available && prStatus.pr && (
                      <div className={styles['workbench-meta-row']}>
                        <span className={`${styles['subagent-role-badge']} ${styles['subagent-role-badge-accent']}`}>
                          PR #{prStatus.pr.number} ({prStatus.pr.state})
                        </span>
                        <span className={styles['subagent-role-desc']}>{prStatus.pr.title}</span>
                        {prStatus.pr.checksSummary && (
                          <span className={styles['subagent-role-badge']}>
                            CI {prStatus.pr.checksSummary.passed}/{prStatus.pr.checksSummary.total}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Worktree Creation Bar */}
                  <div className={styles['subagent-role-form-grid']}>
                    <input
                      className={styles['subagent-role-input']}
                      value={worktreeTaskId}
                      placeholder={t('settings.workbench.worktreeTaskIdPlaceholder')}
                      onChange={(e) => setWorktreeTaskId(e.target.value)}
                    />
                    <div className={styles['subagent-role-actions']}>
                      <input
                        className={styles['subagent-role-input']}
                        value={worktreeBranch}
                        placeholder={t('settings.workbench.worktreeBranchPlaceholder')}
                        onChange={(e) => setWorktreeBranch(e.target.value)}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy || !worktreeTaskId.trim()}
                        onClick={handleCreateWorktree}
                      >
                        {t('settings.workbench.createWorktree')}
                      </Button>
                    </div>
                  </div>

                  {/* Worktrees List */}
                  {worktrees.map((wt) => (
                    <div key={wt.path} className={styles['subagent-queue-row']} data-worktree-path={wt.path}>
                      <div className={styles['subagent-role-title-group']}>
                        <span className={styles['subagent-role-name']}>{wt.branch || wt.head?.slice(0, 8)}</span>
                        <span className={styles['subagent-role-id']}>{wt.anchorKey}</span>
                        {wt.isMain && (
                          <span className={styles['subagent-role-badge']}>{t('settings.workbench.mainWorktree')}</span>
                        )}
                      </div>
                      {!wt.isMain && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => handleRemoveWorktree(wt.path)}
                        >
                          {t('settings.workbench.remove')}
                        </Button>
                      )}
                    </div>
                  ))}

                  {/* Working Tree Diff Preview */}
                  {gitDiff && (
                    <div className={styles['subagent-role-card']} data-testid="workbench-git-diff">
                      <div className={styles['subagent-role-header']}>
                        <span className={styles['subagent-role-name']}>
                          {t('settings.workbench.diffPreview')} ({gitDiff.files.length})
                        </span>
                        {gitDiff.truncated && (
                          <span className={styles['subagent-role-badge']}>{t('settings.workbench.diffTruncated')}</span>
                        )}
                      </div>
                      {gitDiff.files.length === 0 ? (
                        <div className={styles['subagent-queue-empty']}>{t('settings.workbench.noDiff')}</div>
                      ) : (
                        <>
                          <div className={styles['subagent-role-badges']}>
                            {gitDiff.files.map((f) => (
                              <span key={`${f.status}:${f.path}`} className={styles['subagent-role-badge']}>
                                {f.status} {f.path}
                              </span>
                            ))}
                          </div>
                          {gitDiff.patch && (
                            <pre className={styles['workbench-diff-pre']}>{gitDiff.patch}</pre>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className={styles['subagent-queue-empty']}>{t('settings.workbench.notGitRepo')}</div>
              )}
            </div>
          )}
        </div>
      )}
    </SettingsSection>
  );
}
