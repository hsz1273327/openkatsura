import React, { useCallback, useEffect, useState } from 'react';
import { hanaFetch } from '../../api';
import { t } from '../../helpers';
import { useSettingsStore } from '../../store';
import { SettingsSection } from '../../components/SettingsSection';
import { SettingsRow } from '../../components/SettingsRow';
import { SelectWidget } from '@/ui';
import styles from '../../Settings.module.css';

interface JudgeModelItem {
  id: string;
  name: string;
  provider: string;
  labels: string[];
  defaultThreshold: number;
  source: 'plugin' | 'provider' | 'catalog' | 'pi_classifier';
}

interface JudgeModelRef {
  provider: string;
  id: string;
}

const LOADING_SELECT_VALUE = '__loading';

function sourceLabel(source: JudgeModelItem['source']): string {
  switch (source) {
    case 'plugin':
      return t('settings.judge.sourcePlugin');
    case 'provider':
      return t('settings.judge.sourceProvider');
    case 'catalog':
      return t('settings.judge.sourceCatalog');
    case 'pi_classifier':
      return t('settings.judge.sourcePi');
    default:
      return source;
  }
}

export function JudgeModelSection() {
  const showToast = useSettingsStore(s => s.showToast);
  const [models, setModels] = useState<JudgeModelItem[]>([]);
  const [defaultModel, setDefaultModel] = useState<JudgeModelRef | null>(null);
  const [loading, setLoading] = useState(true);

  const loadJudgeModels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hanaFetch('/api/judge/models');
      if (!res.ok) {
        setModels([]);
        setDefaultModel(null);
        return;
      }
      const data = await res.json();
      setModels(Array.isArray(data?.models) ? data.models : []);
      setDefaultModel(data?.defaultModel || null);
    } catch {
      setModels([]);
      setDefaultModel(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadJudgeModels();
  }, [loadJudgeModels]);

  const saveDefaultJudgeModel = async (next: JudgeModelRef | null) => {
    try {
      const res = await hanaFetch('/api/judge/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultModel: next }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showToast(data?.error || t('settings.saveFailed'), 'error');
        return;
      }
      setDefaultModel(data?.config?.defaultModel || null);
      showToast(t('settings.saved'), 'success');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg || t('settings.saveFailed'), 'error');
    }
  };

  const selectValue = loading
    ? LOADING_SELECT_VALUE
    : defaultModel
      ? `${defaultModel.provider}/${defaultModel.id}`
      : '';

  const hasCurrentInList = Boolean(
    defaultModel && models.some(m => m.provider === defaultModel.provider && m.id === defaultModel.id),
  );

  return (
    <SettingsSection title={t('settings.judge.title')}>
      <SettingsRow
        label={t('settings.judge.defaultModel')}
        hint={
          !loading && models.length === 0
            ? t('settings.judge.emptyHint')
            : `${t('settings.judge.discoveredCount')}: ${models.length}`
        }
        control={
          <SelectWidget
            value={selectValue}
            disabled={loading || (models.length === 0 && !defaultModel)}
            onChange={(val) => {
              if (val === LOADING_SELECT_VALUE) return;
              if (!val) {
                saveDefaultJudgeModel(null);
                return;
              }
              const [provider, ...rest] = val.split('/');
              saveDefaultJudgeModel({ provider, id: rest.join('/') });
            }}
            options={[
              ...(loading
                ? [{ value: LOADING_SELECT_VALUE, label: t('common.loading'), disabled: true }]
                : [{ value: '', label: t('settings.judge.autoFirst') }]),
              ...(!loading && defaultModel && !hasCurrentInList
                ? [{
                    value: `${defaultModel.provider}/${defaultModel.id}`,
                    label: `${defaultModel.provider} / ${defaultModel.id}`,
                    disabled: true,
                  }]
                : []),
              ...(!loading
                ? models.map(m => ({
                    value: `${m.provider}/${m.id}`,
                    label: `${m.provider} / ${m.name || m.id} (${sourceLabel(m.source)})`,
                  }))
                : []),
            ]}
          />
        }
      />

      {!loading && models.length > 0 && (
        <div className={styles['pv-fav-list']}>
          {models.map(model => {
            const isDefault = defaultModel?.provider === model.provider && defaultModel?.id === model.id;
            return (
              <div key={`${model.provider}/${model.id}`} className={styles['pv-fav-item']}>
                <span className={styles['pv-fav-item-name']} title={`${model.provider}/${model.id}`}>
                  {model.provider} / {model.name || model.id}
                </span>
                <span className={styles['pv-fav-item-id']}>
                  {sourceLabel(model.source)} · {model.labels.join(', ')}
                </span>
                {isDefault && (
                  <span className={styles['settings-default-badge']}>
                    {t('settings.media.default')}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </SettingsSection>
  );
}
