/**
 * Bridge state management hook — loads status, saves config, tests platforms.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useSettingsStore } from '../../store';
import { hanaFetch } from '../../api';
import { loadSettingsConfig, updateSettingsSnapshot } from '../../actions';
import { t } from '../../helpers';
import type { BridgePermissionMode, KnownUser } from './BridgeWidgets';
import {
  useBridgeCredentialDrafts,
  type BridgeCredentialFieldValues,
  type StoredBridgeSecrets,
} from './useBridgeSecretDrafts';

// ── Types ──

interface PlatformStatusBase {
  status?: string;
  error?: string;
  enabled?: boolean;
  allowGuests?: boolean;
  agentId?: string | null;
}

export interface TelegramStatus extends PlatformStatusBase { token?: string; hasToken?: boolean }
export type FeishuRegion = 'feishu_cn' | 'lark_global';
export interface FeishuStatus extends PlatformStatusBase { appId?: string; appSecret?: string; hasAppSecret?: boolean; region?: FeishuRegion; domain?: string | null }
export interface DingTalkStatus extends PlatformStatusBase {
  corpId?: string;
  clientId?: string;
  clientSecret?: string;
  hasClientSecret?: boolean;
  robotCode?: string;
  apiBaseUrl?: string;
  restBaseUrl?: string;
}
export interface QQStatus extends PlatformStatusBase { appID?: string; appSecret?: string; hasAppSecret?: boolean }
export interface WechatStatus extends PlatformStatusBase { token?: string }

export interface BridgeConfigFieldDescriptor {
  key: string;
  label: string;
  type: 'string' | 'secret' | 'select' | 'boolean';
  required?: boolean;
  placeholder?: string;
  description?: string;
  defaultValue?: string | boolean;
  options?: Array<{ value: string; label: string }>;
  legacyKeys?: string[];
}

export interface RegisteredBridgePlatform {
  id: string;
  displayName: string;
  description?: string;
  connectionMode?: string;
  connectsAsync?: boolean;
  configSchema?: BridgeConfigFieldDescriptor[];
  secretFields?: string[];
  actions?: string[];
}

export interface BridgeWorkstation {
  id: string;
  name: string;
  platform: string;
  agentId: string;
  enabled: boolean;
  allowGuests: boolean;
  owner: string | null;
  status?: string;
  error?: string | null;
  configured?: boolean;
  knownUsers?: KnownUser[];
  [key: string]: unknown;
}

export interface WorkstationTestResult {
  ok: boolean;
  message: string;
  botName?: string | null;
}

export interface BridgeStatus {
  agentId?: string | null;
  platforms?: RegisteredBridgePlatform[];
  telegram: TelegramStatus;
  feishu: FeishuStatus;
  dingtalk: DingTalkStatus;
  whatsapp: PlatformStatusBase;
  qq: QQStatus;
  wechat: WechatStatus;
  permissionMode: BridgePermissionMode;
  readOnly: boolean;
  receiptEnabled: boolean;
  richStreamingEnabled: boolean;
  knownUsers: Record<string, KnownUser[] | undefined>;
  owner: Record<string, string | undefined>;
  [platformId: string]: unknown;
}

export type BridgePlatform = string;

function normalizeFeishuRegion(value: unknown): FeishuRegion {
  return value === 'lark_global' ? 'lark_global' : 'feishu_cn';
}

function normalizeBridgeStatus(data: unknown): BridgeStatus | null {
  if (!data || typeof data !== 'object') return null;
  const value = data as Partial<BridgeStatus>;
  return {
    ...value,
    agentId: value.agentId || null,
    platforms: Array.isArray(value.platforms) ? value.platforms : undefined,
    telegram: value.telegram || {},
    feishu: value.feishu || {},
    dingtalk: value.dingtalk || {},
    whatsapp: value.whatsapp || {},
    qq: value.qq || {},
    wechat: value.wechat || {},
    permissionMode: value.permissionMode || (value.readOnly === true ? 'read_only' : 'auto'),
    readOnly: value.readOnly === true,
    receiptEnabled: value.receiptEnabled !== false,
    richStreamingEnabled: value.richStreamingEnabled !== false,
    knownUsers: value.knownUsers || {},
    owner: value.owner || {},
  };
}

function bridgeEditableFields(status: BridgeStatus | null): BridgeCredentialFieldValues {
  return {
    feishuAppId: status?.feishu?.appId || '',
    feishuRegion: normalizeFeishuRegion(status?.feishu?.region),
    dingtalkCorpId: status?.dingtalk?.corpId || '',
    dingtalkClientId: status?.dingtalk?.clientId || '',
    dingtalkRobotCode: status?.dingtalk?.robotCode || '',
    dingtalkApiBaseUrl: status?.dingtalk?.apiBaseUrl || status?.dingtalk?.restBaseUrl || '',
    qqAppId: status?.qq?.appID || '',
  };
}

function hasStoredSecret(flag: unknown, maskedValue: unknown) {
  return typeof flag === 'boolean' ? flag : typeof maskedValue === 'string' && maskedValue.length > 0;
}

function storedBridgeSecrets(status: BridgeStatus | null): StoredBridgeSecrets {
  return {
    telegramToken: hasStoredSecret(status?.telegram?.hasToken, status?.telegram?.token),
    feishuAppSecret: hasStoredSecret(status?.feishu?.hasAppSecret, status?.feishu?.appSecret),
    dingtalkClientSecret: hasStoredSecret(status?.dingtalk?.hasClientSecret, status?.dingtalk?.clientSecret),
    qqAppSecret: hasStoredSecret(status?.qq?.hasAppSecret, status?.qq?.appSecret),
  };
}

export function useBridgeState({ includeWorkstations = false }: { includeWorkstations?: boolean } = {}) {
  // Atomic selectors: only re-render when these specific fields change
  const showToast = useSettingsStore(s => s.showToast);
  const currentAgentId = useSettingsStore(s => s.currentAgentId);
  const settingsSnapshot = useSettingsStore(s => s.settingsSnapshot.data);
  const snapshotBridgeStatus = settingsSnapshot?.agentId === currentAgentId
    ? normalizeBridgeStatus(settingsSnapshot.bridgeStatus)
    : null;
  const snapshotFields = bridgeEditableFields(snapshotBridgeStatus);

  // Selected agent for bridge config / AGENTS.public.md
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    currentAgentId
  );
  const [workstations, setWorkstations] = useState<BridgeWorkstation[] | null>(null);
  const [workstationPlatforms, setWorkstationPlatforms] = useState<RegisteredBridgePlatform[] | null>(null);
  const [testingWorkstationId, setTestingWorkstationId] = useState<string | null>(null);
  const [workstationTestResults, setWorkstationTestResults] = useState<Record<string, WorkstationTestResult>>({});
  const [statusState, setStatusState] = useState<{
    ownerId: string | null;
    value: BridgeStatus | null;
  } | null>(() => snapshotBridgeStatus ? {
    ownerId: currentAgentId,
    value: snapshotBridgeStatus,
  } : null);
  const status = statusState?.ownerId === selectedAgentId ? statusState.value : null;
  const [testingState, setTestingState] = useState<{
    ownerId: string | null;
    platform: BridgePlatform;
    requestId: number;
  } | null>(null);
  const testingPlatform = testingState?.ownerId === selectedAgentId
    ? testingState.platform
    : null;
  const [globalSettingsSaving, setGlobalSettingsSaving] = useState(false);
  const selectedAgentIdRef = useRef(selectedAgentId);
  selectedAgentIdRef.current = selectedAgentId;
  const statusRequestIdRef = useRef(0);
  const testRequestIdRef = useRef(0);
  const liveStatusOwnersRef = useRef(new Set<string>());

  // Sync initial value when store becomes ready (only if null)
  useEffect(() => {
    if (selectedAgentId) return;
    if (currentAgentId) setSelectedAgentId(currentAgentId);
  }, [currentAgentId, selectedAgentId]);

  // AGENTS.public.md — keyed to selectedAgentId
  const initialPublicAgentsMd = settingsSnapshot?.agentId === currentAgentId ? settingsSnapshot.publicAgents || '' : '';
  const [publicAgentsMd, setPublicAgentsMd] = useState(initialPublicAgentsMd);
  const [publicAgentsMdOriginal, setPublicAgentsMdOriginal] = useState(initialPublicAgentsMd);

  const {
    drafts: secretDrafts,
    fields: credentialFields,
    setTelegramToken: setTgToken,
    setFeishuAppSecret: setFsAppSecret,
    setDingTalkClientSecret: setDtClientSecret,
    setQQAppSecret: setQqAppSecret,
    setFeishuAppId: setFsAppId,
    setFeishuRegion: setFsRegion,
    setDingTalkCorpId: setDtCorpId,
    setDingTalkClientId: setDtClientId,
    setDingTalkRobotCode: setDtRobotCode,
    setDingTalkApiBaseUrl: setDtApiBaseUrl,
    setQQAppId: setQqAppId,
    syncStoredSecrets,
    syncCredentialFields,
    captureSubmission,
    captureFieldSubmissions,
    markSubmissionSaved,
    markFieldSubmissionsSaved,
  } = useBridgeCredentialDrafts(
    selectedAgentId,
    storedBridgeSecrets(snapshotBridgeStatus),
    snapshotFields,
  );

  const applyStatus = useCallback((nextStatus: BridgeStatus | null, statusOwnerId: string | null) => {
    setStatusState({ ownerId: statusOwnerId, value: nextStatus });
    syncCredentialFields(statusOwnerId, bridgeEditableFields(nextStatus));
    syncStoredSecrets(statusOwnerId, storedBridgeSecrets(nextStatus));
  }, [syncCredentialFields, syncStoredSecrets]);

  useEffect(() => {
    if (!selectedAgentId) return;
    if (settingsSnapshot?.agentId !== selectedAgentId) return;
    if (liveStatusOwnersRef.current.has(selectedAgentId)) return;
    const nextStatus = normalizeBridgeStatus(settingsSnapshot.bridgeStatus);
    if (!nextStatus) return;
    applyStatus(nextStatus, selectedAgentId);
  }, [applyStatus, selectedAgentId, settingsSnapshot?.agentId, settingsSnapshot?.bridgeStatus]);

  // Fetch AGENTS.public.md for selected agent (abort stale requests on agent switch)
  useEffect(() => {
    if (!selectedAgentId) return;
    if (settingsSnapshot?.agentId === selectedAgentId) {
      const content = settingsSnapshot.publicAgents || '';
      setPublicAgentsMd(content);
      setPublicAgentsMdOriginal(content);
      return;
    }
    const ac = new AbortController();
    hanaFetch(`/api/agents/${selectedAgentId}/public-agents-md`, { signal: ac.signal })
      .then(r => r.json())
      .then(data => { setPublicAgentsMd(data.content || ''); setPublicAgentsMdOriginal(data.content || ''); })
      .catch(err => { if (err?.name !== 'AbortError') console.warn('[bridge] fetch public-agents-md failed:', err); });
    return () => ac.abort();
  }, [selectedAgentId, settingsSnapshot]);

  const savePublicAgentsMd = async () => {
    const agentId = selectedAgentId;
    if (!agentId || publicAgentsMd === publicAgentsMdOriginal) return;
    try {
      await hanaFetch(`/api/agents/${agentId}/public-agents-md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: publicAgentsMd }),
      });
      updateSettingsSnapshot(snapshot => (
        snapshot.agentId === agentId ? { ...snapshot, publicAgents: publicAgentsMd } : snapshot
      ));
      setPublicAgentsMdOriginal(publicAgentsMd);
      showToast(t('settings.saved'), 'success');
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };

  const fetchStatusForAgent = useCallback(async (
    agentId: string | null,
    signal?: AbortSignal,
  ): Promise<BridgeStatus | null> => {
    // The status endpoint answers for one named agent. Without an id there is
    // no answer to ask for, so skip the request instead of sending one that
    // would be resolved on the server's terms.
    if (!agentId) return null;
    const requestId = ++statusRequestIdRef.current;
    try {
      const res = await hanaFetch(`/api/bridge/status?agentId=${encodeURIComponent(agentId)}`, signal ? { signal } : undefined);
      const data = await res.json();
      if (
        signal?.aborted
        || requestId !== statusRequestIdRef.current
        || selectedAgentIdRef.current !== agentId
      ) return null;
      const nextStatus = normalizeBridgeStatus(data);
      if (agentId && nextStatus?.agentId && nextStatus.agentId !== agentId) {
        console.warn('[bridge] ignored status owned by another agent:', nextStatus.agentId);
        return null;
      }
      if (agentId) liveStatusOwnersRef.current.add(agentId);
      applyStatus(nextStatus, agentId);
      return nextStatus;
    } catch (err) {
      if (
        (err as Error)?.name === 'AbortError'
        || requestId !== statusRequestIdRef.current
      ) return null;
      console.error('[bridge] load status failed:', err);
      return null;
    }
  }, [applyStatus]); // explicit agentId keeps request ownership stable across selection changes

  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    await fetchStatusForAgent(selectedAgentIdRef.current, signal);
  }, [fetchStatusForAgent]);

  const loadWorkstations = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await hanaFetch('/api/bridge/workstations', signal ? { signal } : undefined);
      const data = await res.json();
      if (signal?.aborted) return;
      setWorkstations(Array.isArray(data?.workstations) ? data.workstations : []);
      if (Array.isArray(data?.platforms)) {
        setWorkstationPlatforms(data.platforms);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      console.error('[bridge] load workstations failed:', err);
    }
  }, []);

  // Auto-fetch when selectedAgentId changes (abort stale on switch)
  useEffect(() => {
    if (!selectedAgentId) return;
    if (settingsSnapshot?.agentId !== selectedAgentId) {
      applyStatus(null, selectedAgentId);
    }
    const ac = new AbortController();
    loadStatus(ac.signal);
    return () => ac.abort();
  }, [applyStatus, selectedAgentId, loadStatus, settingsSnapshot?.agentId]);

  useEffect(() => {
    if (!includeWorkstations) return;
    const ac = new AbortController();
    void loadWorkstations(ac.signal);
    return () => ac.abort();
  }, [includeWorkstations, loadWorkstations]);

  useEffect(() => {
    const handler = () => {
      void loadStatus();
      if (includeWorkstations) void loadWorkstations();
    };
    window.addEventListener('hana-bridge-reload', handler);
    return () => window.removeEventListener('hana-bridge-reload', handler);
  }, [includeWorkstations, loadStatus, loadWorkstations]);

  const createWorkstation = async (input: { platform: string; agentId: string; name?: string }) => {
    try {
      const res = await hanaFetch('/api/bridge/workstations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      const created = data.workstation as BridgeWorkstation;
      setWorkstations((prev) => [...(prev || []), created]);
      showToast(t('settings.saved'), 'success');
      return created;
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
      return null;
    }
  };

  const updateWorkstation = async (
    id: string,
    patch: {
      name?: string;
      credentials?: Record<string, string>;
      enabled?: boolean;
      allowGuests?: boolean;
      owner?: string | null;
    },
  ) => {
    try {
      const res = await hanaFetch(`/api/bridge/workstations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      const updated = data.workstation as BridgeWorkstation;
      setWorkstations((prev) => (prev || []).map((item) => (item.id === id ? updated : item)));
      showToast(t('settings.saved'), 'success');
      return updated;
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
      return null;
    }
  };

  const deleteWorkstation = async (id: string) => {
    try {
      const res = await hanaFetch(`/api/bridge/workstations/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setWorkstations((prev) => (prev || []).filter((item) => item.id !== id));
      showToast(t('settings.saved'), 'success');
      return true;
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
      return false;
    }
  };

  const setWorkstationTestResult = useCallback((id: string, result: WorkstationTestResult | null) => {
    setWorkstationTestResults((prev) => {
      if (!result) {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: result };
    });
  }, []);

  const testWorkstation = async (
    id: string,
    credentials: Record<string, string>,
    useSavedCredentials = false,
  ) => {
    setTestingWorkstationId(id);
    setWorkstationTestResult(id, null);
    try {
      const res = await hanaFetch(`/api/bridge/workstations/${encodeURIComponent(id)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credentials, useSavedCredentials }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        const botName = typeof data?.info?.name === 'string' && data.info.name.trim()
          ? data.info.name.trim()
          : null;
        const message = botName
          ? `${t('settings.bridge.testOk')} (${botName})`
          : t('settings.bridge.testOk');
        setWorkstationTestResult(id, { ok: true, message, botName });
        showToast(message, 'success');
      } else {
        const reason = typeof data?.error === 'string' && data.error.trim()
          ? data.error.trim()
          : (!res.ok ? `HTTP ${res.status}` : '');
        const message = reason
          ? `${t('settings.bridge.testFail')}: ${reason}`
          : t('settings.bridge.testFail');
        setWorkstationTestResult(id, { ok: false, message });
        showToast(message, 'error');
      }
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      const message = reason
        ? `${t('settings.bridge.testFail')}: ${reason}`
        : t('settings.bridge.testFail');
      setWorkstationTestResult(id, { ok: false, message });
      showToast(message, 'error');
    } finally {
      setTestingWorkstationId((prev) => (prev === id ? null : prev));
    }
  };

  const saveBridgeConfig = async (
    plat: string,
    credentials: Record<string, string> | null,
    enabled?: boolean,
    extra?: { allowGuests?: boolean },
  ) => {
    // Snapshot agentId at call time to avoid stale closure
    const agentId = selectedAgentId;
    const secretSubmission = captureSubmission(plat, credentials);
    const fieldSubmissions = captureFieldSubmissions(plat, credentials);
    try {
      const agentQuery = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
      await hanaFetch(`/api/bridge/config${agentQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: plat,
          credentials,
          enabled,
          ...(typeof extra?.allowGuests === 'boolean' ? { allowGuests: extra.allowGuests } : {}),
        }),
      });
      markSubmissionSaved(secretSubmission);
      markFieldSubmissionsSaved(fieldSubmissions);
      showToast(t('settings.saved'), 'success');
      // Only reload if user hasn't switched agent during the save (read latest from ref)
      if (selectedAgentIdRef.current === agentId) await loadStatus();
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };

  const testPlatform = async (
    plat: BridgePlatform,
    credentials: Record<string, string>,
    useSavedCredentials = false,
  ) => {
    const agentId = selectedAgentId;
    const requestId = ++testRequestIdRef.current;
    setTestingState({ ownerId: agentId, platform: plat, requestId });
    const isCurrentTest = () => (
      testRequestIdRef.current === requestId
      && selectedAgentIdRef.current === agentId
    );
    try {
      const agentQuery = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
      const res = await hanaFetch(`/api/bridge/test${agentQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: plat, credentials, useSavedCredentials }),
      });
      const data = await res.json();
      if (!isCurrentTest()) return;
      if (data.ok) {
        const info = plat === 'telegram' ? ` @${data.info?.username || ''}` : '';
        const successText = plat === 'dingtalk' && data.info?.stream?.status === 'not_tested'
          ? t('settings.bridge.dingtalkCredentialTestOk')
          : t('settings.bridge.testOk') + info;
        showToast(successText, 'success');
      } else {
        showToast(t('settings.bridge.testFail') + ': ' + (data.error || ''), 'error');
      }
    } catch (err: unknown) {
      if (isCurrentTest()) {
        showToast(t('settings.bridge.testFail') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
      }
    } finally {
      setTestingState(previous => (
        previous?.requestId === requestId && previous.ownerId === agentId
          ? null
          : previous
      ));
    }
  };

  const setOwner = async (plat: string, userId: string) => {
    const agentId = selectedAgentId;
    try {
      const agentQuery = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
      const res = await hanaFetch(`/api/bridge/owner${agentQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: plat, userId: userId || null }),
      });
      const data = await res.json().catch(() => null);
      if (selectedAgentIdRef.current === agentId) {
        const nextStatus = normalizeBridgeStatus(data?.status);
        if (nextStatus) {
          if (agentId) liveStatusOwnersRef.current.add(agentId);
          applyStatus(nextStatus, agentId);
        }
        else await loadStatus();
      }
      showToast(t('settings.bridge.ownerSaved'), 'success');
    } catch {
      showToast(t('settings.saveFailed'), 'error');
    }
  };

  const saveGlobalSettings = async (partial: { permissionMode?: BridgePermissionMode; readOnly?: boolean; receiptEnabled?: boolean; richStreamingEnabled?: boolean }) => {
    setGlobalSettingsSaving(true);
    try {
      const res = await hanaFetch('/api/bridge/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
      });
      const saved = await res.json();
      if (saved.error) throw new Error(saved.error);
      if (typeof saved.permissionMode === 'string' && typeof saved.readOnly === 'boolean' && typeof saved.receiptEnabled === 'boolean' && typeof saved.richStreamingEnabled === 'boolean') {
        setStatusState(prev => prev?.ownerId === selectedAgentId && prev.value ? {
          ownerId: prev.ownerId,
          value: {
            ...prev.value,
            permissionMode: saved.permissionMode,
            readOnly: saved.readOnly,
            receiptEnabled: saved.receiptEnabled,
            richStreamingEnabled: saved.richStreamingEnabled,
          },
        } : prev);
      }
      showToast(t('settings.saved'), 'success');
      await Promise.all([
        loadStatus(),
        loadSettingsConfig(),
      ]);
    } catch (err: unknown) {
      showToast(t('settings.saveFailed') + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setGlobalSettingsSaving(false);
    }
  };

  return {
    status, testingPlatform, globalSettingsSaving, showToast, loadStatus,
    selectedAgentId, setSelectedAgentId,
    publicAgentsMd, setPublicAgentsMd, savePublicAgentsMd,
    tgToken: secretDrafts.telegramToken.value,
    tgTokenDraft: secretDrafts.telegramToken,
    setTgToken,
    fsAppId: credentialFields.feishuAppId.value, setFsAppId,
    fsAppSecret: secretDrafts.feishuAppSecret.value,
    fsAppSecretDraft: secretDrafts.feishuAppSecret,
    setFsAppSecret, fsRegion: credentialFields.feishuRegion.value as FeishuRegion, setFsRegion,
    dtCorpId: credentialFields.dingtalkCorpId.value, setDtCorpId,
    dtClientId: credentialFields.dingtalkClientId.value, setDtClientId,
    dtClientSecret: secretDrafts.dingtalkClientSecret.value,
    dtClientSecretDraft: secretDrafts.dingtalkClientSecret,
    setDtClientSecret,
    dtRobotCode: credentialFields.dingtalkRobotCode.value, setDtRobotCode,
    dtApiBaseUrl: credentialFields.dingtalkApiBaseUrl.value, setDtApiBaseUrl,
    qqAppId: credentialFields.qqAppId.value, setQqAppId,
    qqAppSecret: secretDrafts.qqAppSecret.value,
    qqAppSecretDraft: secretDrafts.qqAppSecret,
    setQqAppSecret,
    saveBridgeConfig, testPlatform, setOwner, saveGlobalSettings,
    workstations, workstationPlatforms, testingWorkstationId, workstationTestResults,
    setWorkstationTestResult, loadWorkstations, createWorkstation, updateWorkstation, deleteWorkstation, testWorkstation,
  };
}
