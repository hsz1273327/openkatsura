import { useCallback, useEffect, useMemo, useState } from 'react';
import { hanaFetch } from '../api';
import { t } from '../helpers';
import { SettingsSection } from '../components/SettingsSection';
import { SettingsRow } from '../components/SettingsRow';
import { Button, ConfirmDialog, Toggle } from '@/ui';
import { useSettingsStore } from '../store';
import { updateSettingsSnapshot } from '../actions';
import styles from '../Settings.module.css';

interface LinuxDiagnostics {
  pythonExecutable?: string | null;
  sessionType?: string | null;
  atspi?: boolean;
  hasAtspi?: boolean;
  waylandDisplay?: boolean;
  x11Display?: boolean;
  portal?: {
    connected?: boolean;
    portalPresent?: boolean;
    interfaces?: string[];
  };
  screenshotBackends?: string[];
  inputBackends?: string[];
  commands?: Record<string, boolean>;
  hasPortalScreenshot?: boolean;
  hasPortalRemoteDesktop?: boolean;
  hasXdotool?: boolean;
  hasPortalRestoreToken?: boolean;
}

interface ComputerProviderStatus {
  providerId: string;
  status?: {
    available?: boolean;
    reason?: string;
    error?: string;
    sessionType?: string | null;
    desktop?: string | null;
    inputAuthorized?: boolean;
    diagnostics?: LinuxDiagnostics;
    permissions?: Array<{ name?: string; granted?: boolean }>;
  };
}

interface ComputerUseExecutorStatus {
  executorId?: string;
  threadId?: string;
  busy?: boolean;
  activeTask?: {
    taskId?: string;
    summary?: string;
    appId?: string | null;
    appName?: string | null;
    parentSessionPath?: string;
  } | null;
  queueLength?: number;
}

interface ComputerUseStatusResponse {
  selectedProviderId?: string | null;
  executor?: ComputerUseExecutorStatus | null;
  status?: {
    enabled?: boolean;
    platform?: string;
    queue?: {
      length?: number;
    };
    activeLease?: {
      leaseId?: string;
      agentId?: string | null;
      appId?: string | null;
    } | null;
    providers?: ComputerProviderStatus[];
  } | null;
  settings?: {
    enabled?: boolean;
    allow_linux_input_injection?: boolean;
    linux_input_prompted?: boolean;
    linux_portal_restore_token?: string | null;
    app_approvals?: Array<{ providerId: string; appId: string; appName?: string }>;
  };
}

function StatusText({ ok, text }: { ok: boolean; text: string }) {
  return (
    <span style={{
      color: ok ? 'var(--accent)' : 'var(--text-muted)',
      fontSize: '0.78rem',
      whiteSpace: 'nowrap',
      maxWidth: 280,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    }}>
      {text}
    </span>
  );
}

function rememberComputerUseSnapshot(data: ComputerUseStatusResponse) {
  updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    preferences: {
      ...snapshot.preferences,
      computerUse: data,
    },
  }));
}

export function ComputerUseSection() {
  const snapshotComputerUse = useSettingsStore(
    (state) => state.settingsSnapshot?.data?.preferences?.computerUse as ComputerUseStatusResponse | undefined,
  );
  const [data, setData] = useState<ComputerUseStatusResponse | null>(() => snapshotComputerUse || null);
  const [loading, setLoading] = useState(() => !snapshotComputerUse);
  const [saving, setSaving] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [linuxAuthModalOpen, setLinuxAuthModalOpen] = useState(false);
  const showToast = useSettingsStore((state) => state.showToast);
  const platformName = useSettingsStore((state) => state.platformName);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hanaFetch('/api/preferences/computer-use');
      const body = await res.json();
      setData(body);
      rememberComputerUseSnapshot(body);
    } catch (err) {
      console.warn('[computer-use] load status failed:', err);
      const latestSnapshot = useSettingsStore.getState().settingsSnapshot?.data?.preferences?.computerUse as ComputerUseStatusResponse | undefined;
      setData(latestSnapshot || null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!snapshotComputerUse) return;
    setData(snapshotComputerUse);
    setLoading(false);
  }, [snapshotComputerUse]);

  useEffect(() => {
    load();
  }, [load]);

  const selectedProvider = useMemo(() => {
    const id = data?.selectedProviderId || null;
    return data?.status?.providers?.find((provider) => provider.providerId === id) || null;
  }, [data]);

  const isLinux = platformName === 'linux'
    || data?.selectedProviderId === 'linux:atspi'
    || data?.status?.platform === 'linux';

  // data 未到位时传 undefined 给 Toggle，走加载态；加载完成后用真实 boolean。
  const enabled = data ? data.settings?.enabled === true : undefined;
  const allowLinuxInput = data ? data.settings?.allow_linux_input_injection === true : undefined;
  const available = selectedProvider?.status?.available === true;
  const availabilityIssue = selectedProvider?.status?.reason || selectedProvider?.status?.error || '';
  const permissions = selectedProvider?.status?.permissions || [];
  const permissionText = permissions.length > 0
    ? permissions.map((p) => `${p.name || 'permission'}:${p.granted ? 'ok' : 'missing'}`).join(' · ')
    : t('settings.computerUse.permissionsEmpty');
  const inputInjectionPerm = permissions.find((p) => p.name === 'input-injection');
  const linuxInputGranted = allowLinuxInput === true && (
    selectedProvider?.status?.inputAuthorized === true || inputInjectionPerm?.granted === true
  );
  const linuxInputStatusText = allowLinuxInput !== true
    ? t('settings.computerUse.linuxInputDisabled')
    : enabled !== true
      ? t('settings.computerUse.linuxInputAllowed')
      : linuxInputGranted
        ? t('settings.computerUse.linuxInputAuthorized')
        : t('settings.computerUse.linuxInputNeedsPortal');
  const linuxDiag = selectedProvider?.status?.diagnostics;
  const hasAtspiDiag = Boolean(linuxDiag?.atspi ?? linuxDiag?.hasAtspi);
  const linuxDiagSummary = useMemo(() => {
    if (!isLinux) return '';
    if (!linuxDiag) {
      return enabled === true ? t('settings.computerUse.permissionsEmpty') : t('settings.computerUse.linuxDiagnosticsPending');
    }
    const parts: string[] = [];
    const sessionType = selectedProvider?.status?.sessionType || linuxDiag.sessionType || '';
    if (sessionType) parts.push(sessionType);
    parts.push(`AT-SPI:${hasAtspiDiag ? 'ok' : 'missing'}`);
    const portalInterfaces = linuxDiag.portal?.interfaces || [];
    const hasPortalScreenshot = Boolean(
      linuxDiag.hasPortalScreenshot
      || portalInterfaces.includes('org.freedesktop.portal.Screenshot')
      || linuxDiag.screenshotBackends?.includes('portal-screenshot'),
    );
    const hasPortalRemoteDesktop = Boolean(
      linuxDiag.hasPortalRemoteDesktop
      || portalInterfaces.includes('org.freedesktop.portal.RemoteDesktop')
      || linuxDiag.inputBackends?.includes('portal-remotedesktop'),
    );
    const hasRestoreToken = Boolean(
      linuxDiag.hasPortalRestoreToken || data?.settings?.linux_portal_restore_token,
    );
    if (sessionType === 'wayland' || linuxDiag.waylandDisplay) {
      parts.push(`PortalScreenshot:${hasPortalScreenshot ? 'ok' : 'missing'}`);
      parts.push(`PortalInput:${hasPortalRemoteDesktop ? 'ok' : 'missing'}`);
      if (hasRestoreToken) parts.push('restoreToken:saved');
    } else if (sessionType === 'x11' || linuxDiag.x11Display) {
      const hasXdotool = Boolean(linuxDiag.commands?.xdotool ?? linuxDiag.hasXdotool);
      parts.push(`xdotool:${hasXdotool ? 'ok' : 'missing'}`);
    }
    return parts.join(' · ');
  }, [data?.settings?.linux_portal_restore_token, enabled, hasAtspiDiag, isLinux, linuxDiag, selectedProvider?.status?.sessionType]);
  const approvals = data?.settings?.app_approvals || [];
  const approvalsText = approvals.length > 0
    ? approvals.map((item) => item.appName || item.appId).join(' · ')
    : t('settings.computerUse.approvalsEmpty');
  const activeLease = data?.status?.activeLease;
  const executor = data?.executor || null;
  const queueLength = Math.max(executor?.queueLength ?? 0, data?.status?.queue?.length ?? 0);
  const queueLabel = queueLength > 0 ? t('settings.computerUse.queueWaiting', { count: queueLength }) : '';
  const activeHolderBase = executor?.activeTask
    ? executor.activeTask.appName || executor.activeTask.appId || executor.activeTask.summary || t('settings.computerUse.active')
    : activeLease
      ? activeLease.appId || activeLease.agentId || activeLease.leaseId || t('settings.computerUse.active')
      : '';
  const activeLeaseText = activeHolderBase
    ? (queueLabel ? `${activeHolderBase} · ${queueLabel}` : activeHolderBase)
    : queueLabel || t('settings.computerUse.idle');
  const executorAvailable = Boolean(enabled && executor);
  const executorText = !enabled
    ? t('settings.computerUse.executorDisabled')
    : !executor
      ? t('settings.computerUse.unavailable')
      : executor.busy
        ? t('settings.computerUse.executorBusy', { count: queueLength })
        : t('settings.computerUse.executorReady');

  const saveSettingsPatch = async (patch: Record<string, unknown>) => {
    if (!data) return;
    setSaving(true);
    try {
      const res = await hanaFetch('/api/preferences/computer-use', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: patch }),
      });
      const body = await res.json();
      const nextData = {
        ...(data || {}),
        settings: {
          ...(data?.settings || {}),
          ...(body.settings || {}),
        },
      };
      setData(nextData);
      rememberComputerUseSnapshot(nextData);
      await load();
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setSaving(false);
    }
  };

  const requestPermissions = async (options: { prompt?: boolean; requestInputInjection?: boolean } = {}) => {
    setRequesting(true);
    try {
      await hanaFetch('/api/preferences/computer-use/request-permissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: data?.selectedProviderId || undefined,
          ...(typeof options.prompt === 'boolean' ? { prompt: options.prompt } : {}),
          ...(typeof options.requestInputInjection === 'boolean'
            ? { requestInputInjection: options.requestInputInjection }
            : {}),
        }),
      });
      await load();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`${t('settings.computerUse.requestPermissionsFailed')}: ${message}`, 'error');
    } finally {
      setRequesting(false);
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    if (!data) return;
    if (next && isLinux && data.settings?.linux_input_prompted !== true) {
      setLinuxAuthModalOpen(true);
      return;
    }
    await saveSettingsPatch({ enabled: next });
  };

  const handleConfirmLinuxAuthorizeAndEnable = async () => {
    setLinuxAuthModalOpen(false);
    await saveSettingsPatch({
      enabled: true,
      allow_linux_input_injection: true,
      linux_input_prompted: true,
    });
    await requestPermissions({ prompt: true, requestInputInjection: true });
  };

  const handleEnableLinuxBasicOnly = async () => {
    setLinuxAuthModalOpen(false);
    await saveSettingsPatch({
      enabled: true,
      allow_linux_input_injection: false,
      linux_input_prompted: true,
    });
  };

  const handleToggleLinuxInputAuth = async (next: boolean) => {
    if (!data) return;
    if (next) {
      await saveSettingsPatch({
        allow_linux_input_injection: true,
        linux_input_prompted: true,
      });
      await requestPermissions({ prompt: true, requestInputInjection: true });
      return;
    }
    await saveSettingsPatch({
      allow_linux_input_injection: false,
      linux_portal_restore_token: null,
      linux_input_prompted: true,
    });
  };

  const refreshButton = (
    <button
      className={styles['settings-save-btn-sm']}
      onClick={load}
      disabled={loading}
      style={{ minWidth: 72 }}
    >
      {t('settings.computerUse.refresh')}
    </button>
  );

  const permissionsButton = (
    <button
      className={styles['settings-save-btn-sm']}
      onClick={() => requestPermissions()}
      disabled={requesting || loading}
      style={{ minWidth: 120 }}
    >
      {t('settings.computerUse.requestPermissions')}
    </button>
  );

  return (
    <>
      <SettingsSection
        title={t('settings.computerUse.title')}
        description={t('settings.computerUse.description')}
        context={refreshButton}
      >
        <SettingsSection.Warning data-testid="computer-use-experimental-warning">
          {t('settings.computerUse.experimentalWarning')}
        </SettingsSection.Warning>
        <SettingsRow
          label={t('settings.computerUse.enabled')}
          hint={t('settings.computerUse.enabledHint')}
          control={<Toggle on={enabled} onChange={handleToggleEnabled} disabled={saving} />}
        />
        {isLinux && (
          <SettingsRow
            label={t('settings.computerUse.linuxInputAuth')}
            hint={t('settings.computerUse.linuxInputAuthHint')}
            control={(
              <span className={styles['computer-use-control-group']}>
                <StatusText ok={linuxInputGranted} text={linuxInputStatusText} />
                <Toggle
                  on={allowLinuxInput}
                  onChange={handleToggleLinuxInputAuth}
                  disabled={saving || requesting}
                />
              </span>
            )}
          />
        )}
        <SettingsRow
          label={t('settings.computerUse.provider')}
          control={<StatusText ok={!!data?.selectedProviderId} text={data?.selectedProviderId || '-'} />}
        />
        <SettingsRow
          label={t('settings.computerUse.availability')}
          hint={availabilityIssue || undefined}
          control={<StatusText ok={available} text={available ? t('settings.computerUse.available') : t('settings.computerUse.unavailable')} />}
        />
        {isLinux && (
          <SettingsRow
            label={t('settings.computerUse.linuxDiagnostics')}
            control={(
              <StatusText
                ok={hasAtspiDiag}
                text={linuxDiagSummary || t('settings.computerUse.permissionsEmpty')}
              />
            )}
          />
        )}
        <SettingsRow
          label={t('settings.computerUse.permissions')}
          hint={isLinux ? t('settings.computerUse.linuxPermissionsHint') : t('settings.computerUse.permissionsHint')}
          control={permissionsButton}
        />
        <SettingsRow
          label={t('settings.computerUse.permissionsStatus')}
          control={<StatusText ok={permissions.every((p) => p.granted !== false)} text={permissionText} />}
        />
        <SettingsRow
          label={t('settings.computerUse.approvals')}
          control={<StatusText ok={approvals.length > 0} text={approvalsText} />}
        />
        <SettingsRow
          label={t('settings.computerUse.executor')}
          control={<StatusText ok={executorAvailable && !executor?.busy} text={executorText} />}
        />
        <SettingsRow
          label={t('settings.computerUse.activeSession')}
          control={<StatusText ok={!activeLease && !executor?.busy} text={activeLeaseText} />}
        />
      </SettingsSection>

      <ConfirmDialog
        open={linuxAuthModalOpen}
        scope="window"
        title={t('settings.computerUse.linuxAuthPromptTitle')}
        confirmLabel={t('settings.computerUse.linuxAuthAuthorizeAndEnable')}
        cancelLabel={t('common.cancel')}
        busy={saving || requesting}
        onConfirm={handleConfirmLinuxAuthorizeAndEnable}
        onCancel={() => setLinuxAuthModalOpen(false)}
      >
        <div className={styles['computer-use-modal-body']} data-testid="linux-auth-prompt-dialog">
          <p>{t('settings.computerUse.linuxAuthPromptBody')}</p>
          <p className={styles['computer-use-modal-note']}>{t('settings.computerUse.linuxAuthPromptHint')}</p>
          <div className={styles['computer-use-modal-secondary']}>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving || requesting}
              onClick={handleEnableLinuxBasicOnly}
            >
              {t('settings.computerUse.linuxAuthEnableBasicOnly')}
            </Button>
          </div>
        </div>
      </ConfirmDialog>
    </>
  );
}
