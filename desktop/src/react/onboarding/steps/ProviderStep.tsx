/**
 * ProviderStep.tsx — Step 2: Provider configuration, live marketplace plugin install, and connection test
 */

import { useState, useCallback, useEffect, useMemo } from 'react';
import { PROVIDER_PRESETS } from '../constants';
import type { ProviderPreset } from '../constants';
import { CURATED_PROVIDER_PLUGINS, getProviderPresetLabel } from '../../utils/provider-presets';
import { describeOnboardingError, testConnection, saveProvider as saveProviderAction } from '../onboarding-actions';
import type { HanaFetch, OnboardingVerificationPlan } from '../onboarding-actions';
import { StepContainer, Multiline } from '../onboarding-ui';
import { SelectWidget } from '@/ui';

// ── SVG Icons (local to this step) ──

const EyeIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" width="16" height="16">
    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const EyeOffIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" width="16" height="16">
    <path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24" />
    <line x1="1" y1="1" x2="23" y2="23" />
  </svg>
);

interface InstalledPluginSummary {
  id: string;
  name?: string;
  enabled?: boolean;
  status?: string;
  capabilities?: string[];
}

interface MarketplacePluginSummary {
  id: string;
  name: string;
  categories?: string[];
  permissions?: string[];
  installed?: boolean;
  canInstall?: boolean;
}

interface ProviderStepProps {
  preview: boolean;
  hanaFetch: HanaFetch;
  agentId: string;
  verificationPlan: OnboardingVerificationPlan;
  goToStep: (index: number) => void;
  showError: (msg: string) => void;
  onProviderReady: (providerName: string, providerUrl: string, providerApi: string, apiKey: string) => void;
}

export function ProviderStep({
  preview, hanaFetch, agentId, verificationPlan, goToStep, showError, onProviderReady,
}: ProviderStepProps) {
  // ── Provider state ──
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);
  const [providerName, setProviderName] = useState('');
  const [providerUrl, setProviderUrl] = useState('');
  const [providerApi, setProviderApi] = useState('openai-completions');
  const [apiKey, setApiKey] = useState('');
  const [isLocalProvider, setIsLocalProvider] = useState(false);
  const [connectionTested, setConnectionTested] = useState(false);
  const [testStatus, setTestStatus] = useState<{ type: '' | 'loading' | 'success' | 'error'; text: string }>({ type: '', text: '' });
  const [showKey, setShowKey] = useState(false);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [providerSearch, setProviderSearch] = useState('');

  // ── Dynamic plugin providers & marketplace discovery ──
  const [pluginPresets, setPluginPresets] = useState<ProviderPreset[]>([]);
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginSummary[]>([]);
  const [marketplacePlugins, setMarketplacePlugins] = useState<MarketplacePluginSummary[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(!preview);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);

  // ── Custom provider fields ──
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customApi, setCustomApi] = useState('openai-completions');

  const refreshPluginProviders = useCallback(async (): Promise<ProviderPreset[]> => {
    if (preview) return [];
    let dynamicPresets: ProviderPreset[] = [];
    try {
      const [summaryOutcome, pluginsOutcome, marketplaceOutcome] = await Promise.allSettled([
        hanaFetch('/api/providers/summary'),
        hanaFetch('/api/plugins'),
        hanaFetch('/api/plugins/marketplace'),
      ]);

      if (summaryOutcome.status === 'fulfilled' && summaryOutcome.value?.ok) {
        const data = await summaryOutcome.value.json();
        const rawProviders = data?.providers;
        const rows: Array<Record<string, unknown>> = Array.isArray(rawProviders)
          ? rawProviders
          : (rawProviders && typeof rawProviders === 'object'
              ? Object.entries(rawProviders as Record<string, unknown>).map(([key, val]) => (
                  val && typeof val === 'object' ? { id: key, ...(val as Record<string, unknown>) } : { id: key }
                ))
              : []);
        dynamicPresets = [];
        for (const row of rows) {
          if (!row || typeof row !== 'object' || !row.plugin_id) continue;
          const id = String(row.id || '').trim();
          if (!id) continue;
          dynamicPresets.push({
            value: id,
            label: String(row.display_name || row.name || id),
            url: String(row.base_url || ''),
            api: String(row.api || 'openai-completions'),
            local: row.provider_class === 'local-runtime',
            pluginId: String(row.plugin_id),
            providerClass: String(row.provider_class || 'cloud-api'),
          });
        }
        setPluginPresets(dynamicPresets);
      }

      if (pluginsOutcome.status === 'fulfilled' && pluginsOutcome.value?.ok) {
        const data = await pluginsOutcome.value.json();
        const list: InstalledPluginSummary[] = Array.isArray(data)
          ? data
          : (Array.isArray(data?.plugins) ? data.plugins : []);
        const providerPlugins: InstalledPluginSummary[] = list.filter((p: InstalledPluginSummary) => {
          const caps = Array.isArray(p?.capabilities) ? p.capabilities : [];
          return caps.includes('app/provider.provide') || String(p?.id || '').includes('provider-');
        });
        setInstalledPlugins(providerPlugins);
      }

      if (marketplaceOutcome.status === 'fulfilled' && marketplaceOutcome.value?.ok) {
        const data = await marketplaceOutcome.value.json();
        const list = Array.isArray(data?.plugins) ? data.plugins : [];
        const providerEntries: MarketplacePluginSummary[] = list.filter((p: MarketplacePluginSummary) => {
          const cats = Array.isArray(p?.categories) ? p.categories : [];
          const perms = Array.isArray(p?.permissions) ? p.permissions : [];
          return cats.includes('provider') || perms.includes('app/provider.provide');
        });
        setMarketplacePlugins(providerEntries);
      }
    } catch {
      // Non-fatal in preview or restricted test harnesses
    } finally {
      setPluginsLoading(false);
    }
    return dynamicPresets;
  }, [preview, hanaFetch]);

  useEffect(() => {
    void refreshPluginProviders();
  }, [refreshPluginProviders]);

  const allPresets = useMemo(() => {
    const customEntry = PROVIDER_PRESETS.find((p) => p.custom);
    const corePresets = PROVIDER_PRESETS.filter((p) => !p.custom);
    const seen = new Set(corePresets.map((p) => p.value));
    const merged: ProviderPreset[] = [...corePresets];
    for (const preset of pluginPresets) {
      if (!seen.has(preset.value)) {
        seen.add(preset.value);
        merged.push(preset);
      }
    }
    if (customEntry) merged.push(customEntry);
    return merged;
  }, [pluginPresets]);

  // ── Preset selection ──
  const selectPreset = useCallback((preset: ProviderPreset) => {
    setSelectedPreset(preset.value);
    setProviderMenuOpen(false);
    setProviderSearch('');
    setConnectionTested(false);
    setTestStatus({ type: '', text: '' });

    if (preset.custom) {
      setProviderName(customName.trim().toLowerCase().replace(/\s+/g, '-'));
      setProviderUrl(customUrl.trim());
      setProviderApi(customApi);
      setIsLocalProvider(false);
    } else {
      setProviderName(preset.value);
      setProviderUrl(preset.url);
      setProviderApi(preset.api);
      setIsLocalProvider(!!preset.local);
      if (preset.local) setApiKey('');
    }
  }, [customName, customUrl, customApi]);

  const handleEnablePlugin = useCallback(async (pluginId: string) => {
    if (preview) return;
    setBusyPluginId(pluginId);
    try {
      const res = await hanaFetch(`/api/plugins/${encodeURIComponent(pluginId)}/enabled`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      if (!res?.ok) {
        throw new Error(t('onboarding.error'));
      }
      const freshPresets = await refreshPluginProviders();
      const matched = freshPresets.find((p) => p.pluginId === pluginId);
      if (matched) selectPreset(matched);
    } catch (err) {
      showError(describeOnboardingError(err, t('onboarding.error')));
    } finally {
      setBusyPluginId(null);
    }
  }, [preview, hanaFetch, refreshPluginProviders, selectPreset, showError]);

  const handleInstallMarketplacePlugin = useCallback(async (plugin: MarketplacePluginSummary) => {
    if (preview) return;
    setBusyPluginId(plugin.id);
    try {
      const perms = Array.isArray(plugin.permissions) && plugin.permissions.length > 0
        ? plugin.permissions
        : ['app/provider.provide'];
      const installRes = await hanaFetch(`/api/plugins/marketplace/${encodeURIComponent(plugin.id)}/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grantedCapabilities: perms }),
      });
      if (!installRes?.ok) {
        const errBody = await installRes?.json?.().catch(() => null);
        throw new Error(errBody?.error || t('onboarding.error'));
      }
      const freshPresets = await refreshPluginProviders();
      const matched = freshPresets.find((p) => p.pluginId === plugin.id);
      if (matched) selectPreset(matched);
    } catch (err) {
      showError(describeOnboardingError(err, t('onboarding.error')));
    } finally {
      setBusyPluginId(null);
    }
  }, [preview, hanaFetch, refreshPluginProviders, selectPreset, showError]);

  const providerLabel = useCallback((preset: ProviderPreset) => (
    preset.custom ? t('onboarding.provider.custom') : getProviderPresetLabel(preset, i18n.locale)
  ), []);

  const selectedProviderLabel = selectedPreset
    ? providerLabel(allPresets.find(preset => preset.value === selectedPreset) || allPresets[allPresets.length - 1])
    : '';

  const providerQuery = providerSearch.trim().toLowerCase();
  const filteredProviders = providerQuery
    ? allPresets.filter(preset => providerLabel(preset).toLowerCase().includes(providerQuery) || preset.value.toLowerCase().includes(providerQuery))
    : allPresets;

  // ── Custom input sync ──
  const onCustomInput = useCallback((name: string, url: string, api: string) => {
    setCustomName(name);
    setCustomUrl(url);
    setCustomApi(api);
    if (selectedPreset === '_custom') {
      setProviderName(name.trim().toLowerCase().replace(/\s+/g, '-'));
      setProviderUrl(url.trim());
      setProviderApi(api);
      setConnectionTested(false);
      setTestStatus({ type: '', text: '' });
    }
  }, [selectedPreset]);

  // ── Local runtime base URL input ──
  const onLocalUrlInput = useCallback((val: string) => {
    setProviderUrl(val);
    setConnectionTested(false);
    setTestStatus({ type: '', text: '' });
  }, []);

  // ── API key input ──
  const onApiKeyInput = useCallback((val: string) => {
    const cleaned = val.replace(/[^\x20-\x7E]/g, '').trim();
    setApiKey(cleaned);
    setConnectionTested(false);
    setTestStatus({ type: '', text: '' });
  }, []);

  // ── Button states ──
  const isCustomPreset = selectedPreset === '_custom';
  const hasKey = !!apiKey || isLocalProvider || isCustomPreset;
  const hasProvider = !!providerName;
  const trimmedProviderUrl = providerUrl.trim();
  const hasUrl = !!trimmedProviderUrl;
  const testBtnDisabled = preview ? false : !(hasProvider && hasUrl && hasKey);
  const nextDisabled = preview ? false : !(hasProvider && hasUrl && hasKey && connectionTested);

  // ── Test connection ──
  const onTest = useCallback(async () => {
    if (preview) {
      setTestStatus({ type: 'success', text: t('onboarding.provider.testSuccess') });
      setConnectionTested(true);
      return;
    }
    setTestStatus({ type: 'loading', text: t('onboarding.provider.testing') });
    try {
      const result = await testConnection({ hanaFetch, providerUrl: trimmedProviderUrl, providerApi, apiKey });
      if (result.ok) {
        setTestStatus({ type: 'success', text: result.text });
        setConnectionTested(true);
      } else {
        setTestStatus({ type: 'error', text: result.text });
        setConnectionTested(false);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestStatus({ type: 'error', text: msg });
      setConnectionTested(false);
    }
  }, [preview, hanaFetch, trimmedProviderUrl, providerApi, apiKey]);

  // ── Next ──
  const onNext = useCallback(async () => {
    if (preview) { goToStep(3); return; }
    if (!connectionTested) return;
    try {
      await saveProviderAction({ hanaFetch, agentId, providerName, providerUrl: trimmedProviderUrl, apiKey, providerApi, verificationPlan });
      onProviderReady(providerName, trimmedProviderUrl, providerApi, apiKey);
      goToStep(3);
    } catch (err) {
      console.error('[onboarding] save provider failed:', err);
      showError(describeOnboardingError(err, t('onboarding.provider.testFailed')));
    }
  }, [preview, connectionTested, hanaFetch, agentId, providerName, trimmedProviderUrl, apiKey, providerApi, verificationPlan, goToStep, showError, onProviderReady]);

  // ── Skip provider setup ──
  const onSkip = useCallback(() => {
    goToStep(4);
  }, [goToStep]);

  const isZh = (i18n.locale || '').startsWith('zh');
  const installedById = useMemo(() => {
    const map = new Map<string, InstalledPluginSummary>();
    for (const plugin of installedPlugins) {
      map.set(plugin.id, plugin);
    }
    return map;
  }, [installedPlugins]);

  return (
    <StepContainer>
      <h1 className="onboarding-title">{t('onboarding.provider.title')}</h1>
      <Multiline className="onboarding-subtitle" text={t('onboarding.provider.subtitle')} />

      <div className="ob-provider-select">
        <button type="button" className="ob-provider-trigger" onClick={() => setProviderMenuOpen(open => !open)}>
          <span>{selectedProviderLabel || t('onboarding.provider.selectPlaceholder')}</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
        {providerMenuOpen && (
          <div className="ob-provider-menu">
            <input
              className="ob-input ob-provider-search"
              type="text"
              placeholder={t('onboarding.provider.searchPlaceholder')}
              value={providerSearch}
              onChange={e => setProviderSearch(e.target.value)}
              autoComplete="off"
              autoFocus
            />
            <div className="ob-provider-options">
              {filteredProviders.length > 0 ? filteredProviders.map(preset => (
                <button
                  key={preset.value}
                  type="button"
                  className={`ob-provider-option${selectedPreset === preset.value ? ' selected' : ''}`}
                  onClick={() => selectPreset(preset)}
                >
                  {providerLabel(preset)}
                </button>
              )) : (
                <div className="ob-provider-empty">{t('onboarding.provider.empty')}</div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Provider Plugins Discovery & One-Click Marketplace Install */}
      <div className="ob-provider-plugins" data-testid="onboarding-provider-plugins">
        <div className="ob-provider-plugins-title">{t('onboarding.provider.pluginsTitle')}</div>
        <div className="ob-provider-plugins-hint">{t('onboarding.provider.pluginsHint')}</div>
        <div className="ob-provider-plugins-list">
          {pluginsLoading ? (
            <div className="ob-provider-plugin-row">
              <span className="ob-provider-plugin-badge">{t('common.loading')}</span>
            </div>
          ) : marketplacePlugins.length > 0 ? (
            marketplacePlugins.map((mp) => {
              const installed = installedById.get(mp.id);
              const active = installed?.enabled === true
                || installed?.status === 'loaded'
                || installed?.status === 'enabled'
                || installed?.status === 'active';
              const isBusy = busyPluginId === mp.id;
              return (
                <div key={mp.id} className="ob-provider-plugin-row">
                  <span className="ob-provider-plugin-name">{mp.name}</span>
                  {active ? (
                    <span className="ob-provider-plugin-badge">{t('onboarding.provider.pluginInstalled')}</span>
                  ) : installed ? (
                    <button
                      type="button"
                      className="ob-test-btn"
                      disabled={isBusy}
                      onClick={() => handleEnablePlugin(mp.id)}
                    >
                      {t('onboarding.provider.pluginEnable')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ob-test-btn"
                      disabled={isBusy || mp.canInstall === false}
                      onClick={() => handleInstallMarketplacePlugin(mp)}
                    >
                      {isBusy ? t('onboarding.provider.pluginInstalling') : t('onboarding.provider.pluginInstall')}
                    </button>
                  )}
                </div>
              );
            })
          ) : (
            CURATED_PROVIDER_PLUGINS.map((item) => {
              const installed = installedById.get(item.id);
              const active = installed?.enabled === true
                || installed?.status === 'loaded'
                || installed?.status === 'enabled'
                || installed?.status === 'active';
              return (
                <div key={item.id} className="ob-provider-plugin-row">
                  <span className="ob-provider-plugin-name">{isZh ? item.nameZh : item.name}</span>
                  {active ? (
                    <span className="ob-provider-plugin-badge">{t('onboarding.provider.pluginInstalled')}</span>
                  ) : installed ? (
                    <button
                      type="button"
                      className="ob-test-btn"
                      disabled={busyPluginId === item.id}
                      onClick={() => handleEnablePlugin(item.id)}
                    >
                      {t('onboarding.provider.pluginEnable')}
                    </button>
                  ) : (
                    <span className="ob-provider-plugin-badge">{t('onboarding.provider.pluginNotInstalled')}</span>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Custom provider fields */}
      {isCustomPreset && (
        <div className="custom-provider-row">
          <div className="custom-provider-fields">
            <div className="custom-field">
              <span className="ob-field-label">{t('onboarding.provider.customName')}</span>
              <input
                className="ob-input"
                type="text"
                placeholder={t('onboarding.provider.customNamePlaceholder')}
                value={customName}
                onChange={e => onCustomInput(e.target.value, customUrl, customApi)}
                autoComplete="off"
              />
            </div>
            <div className="custom-field">
              <span className="ob-field-label">{t('onboarding.provider.customUrl')}</span>
              <input
                className="ob-input"
                type="text"
                placeholder={t('onboarding.provider.customUrlPlaceholder')}
                value={customUrl}
                onChange={e => onCustomInput(customName, e.target.value, customApi)}
                autoComplete="off"
              />
            </div>
            <div className="custom-field">
              <SelectWidget
                className="ob-select-widget"
                triggerClassName="ob-input"
                options={[
                  { value: 'openai-completions', label: 'OpenAI Compatible' },
                  { value: 'anthropic-messages', label: 'Anthropic Messages' },
                ]}
                value={customApi}
                onChange={value => onCustomInput(customName, customUrl, value)}
              />
            </div>
          </div>
        </div>
      )}

      {/* Local runtime base URL */}
      {isLocalProvider && !isCustomPreset && (
        <div className="custom-provider-row" data-testid="onboarding-local-url">
          <div className="custom-field">
            <span className="ob-field-label">{t('onboarding.provider.customUrl')}</span>
            <input
              className="ob-input"
              type="text"
              placeholder={t('onboarding.provider.customUrlPlaceholder')}
              value={providerUrl}
              onChange={e => onLocalUrlInput(e.target.value)}
              autoComplete="off"
            />
          </div>
        </div>
      )}

      {/* API Key */}
      {!isLocalProvider && (
        <>
          <span className="ob-field-label">{t('onboarding.provider.keyLabel')}</span>
          <div className="ob-key-row">
            <input
              className="ob-input"
              type={showKey ? 'text' : 'password'}
              placeholder={isCustomPreset ? t('onboarding.provider.keyOptionalLocal') : t('onboarding.provider.keyPlaceholder')}
              value={apiKey}
              onChange={e => onApiKeyInput(e.target.value)}
              autoComplete="off"
            />
            <button className="ob-key-toggle" onClick={() => setShowKey(!showKey)}>
              {showKey ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>
        </>
      )}

      {/* Test connection */}
      <div className="ob-test-row">
        <button
          className="ob-test-btn"
          disabled={testBtnDisabled}
          onClick={onTest}
        >
          {t('onboarding.provider.test')}
        </button>
        {testStatus.text && (
          <span className={`ob-status ${testStatus.type}`}>{testStatus.text}</span>
        )}
      </div>

      <div className="onboarding-actions">
        <button className="ob-btn ob-btn-secondary" onClick={() => goToStep(1)}>
          {t('onboarding.provider.back')}
        </button>
        <button type="button" className="ob-btn ob-btn-secondary" onClick={onSkip}>
          {t('onboarding.provider.skip')}
        </button>
        <button
          className="ob-btn ob-btn-primary"
          disabled={nextDisabled}
          onClick={onNext}
        >
          {t('onboarding.provider.next')}
        </button>
      </div>
    </StepContainer>
  );
}
