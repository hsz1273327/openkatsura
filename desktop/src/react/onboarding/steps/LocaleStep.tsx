/**
 * LocaleStep.tsx — Step 0: Language selection
 */

import { useState, useCallback } from 'react';
import { LOCALES } from '../constants';
import { describeOnboardingError, saveLocale } from '../onboarding-actions';
import type { HanaFetch, OnboardingVerificationPlan } from '../onboarding-actions';
import { StepContainer, Multiline } from '../onboarding-ui';

interface LocaleStepProps {
  preview: boolean;
  hanaFetch: HanaFetch;
  agentId: string;
  verificationPlan: OnboardingVerificationPlan;
  avatarSrc: string;
  initialLocale: string;
  goToStep: (index: number) => void;
  showError: (msg: string) => void;
  onLocaleChange: (locale: string) => Promise<void>;
}

export function LocaleStep({
  preview, hanaFetch, agentId, verificationPlan, avatarSrc, initialLocale,
  goToStep, showError, onLocaleChange,
}: LocaleStepProps) {
  const [locale, setLocale] = useState(initialLocale);

  const changeLocale = useCallback(async (loc: string) => {
    if (locale === loc) return;
    setLocale(loc);
    await onLocaleChange(loc);
  }, [locale, onLocaleChange]);

  const onNext = useCallback(async () => {
    if (!preview) {
      try {
        await saveLocale(hanaFetch, agentId, locale, verificationPlan);
      } catch (err) {
        console.error('[onboarding] save locale failed:', err);
        showError(describeOnboardingError(err, t('onboarding.error')));
        return;
      }
    }
    goToStep(1);
  }, [preview, hanaFetch, agentId, locale, verificationPlan, goToStep, showError]);

  return (
    <StepContainer>
      <img className="onboarding-avatar" src={avatarSrc} draggable={false} alt="" />
      <h1 className="onboarding-title">{t('onboarding.welcome.title')}</h1>
      <Multiline className="onboarding-subtitle" text={t('onboarding.welcome.subtitle')} />
      <div className="ob-locale-picker">
        {LOCALES.map(loc => (
          <button
            key={loc.value}
            className={`ob-locale-btn${locale === loc.value ? ' active' : ''}`}
            onClick={() => changeLocale(loc.value)}
          >
            <span>{loc.label}</span>
          </button>
        ))}
      </div>
      <div className="onboarding-actions">
        <button className="ob-btn ob-btn-primary" onClick={onNext}>
          {t('onboarding.welcome.next')}
        </button>
      </div>
    </StepContainer>
  );
}
