import { useCallback, useEffect, useRef, useState } from 'react';
import { hanaFetch } from '../../hooks/use-hana-fetch';
import { useI18n } from '../../hooks/use-i18n';
import { useStore } from '../../stores';
import styles from './InputArea.module.css';

export type SessionMode = 'lightweight' | 'engineering';

const SESSION_MODES: SessionMode[] = ['lightweight', 'engineering'];

function sessionModeLabelKey(mode: SessionMode) {
  return mode === 'engineering' ? 'input.sessionModeEngineering' : 'input.sessionModeLightweight';
}

export function SessionModeIcon({ mode }: { mode: SessionMode }) {
  if (mode === 'engineering') {
    return (
      <svg data-session-mode={mode} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
      </svg>
    );
  }
  return (
    <svg data-session-mode={mode} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z" />
    </svg>
  );
}

export function SessionModeButton({
  mode: controlledMode,
  onChange,
  locked = false,
}: {
  mode?: SessionMode;
  onChange?: (mode: SessionMode) => void;
  locked?: boolean;
}) {
  const { t } = useI18n();
  const currentSessionPath = useStore((s) => s.currentSessionPath);
  const pendingNewSession = useStore((s) => s.pendingNewSession);
  const [internalMode, setInternalMode] = useState<SessionMode>(controlledMode || 'lightweight');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const mode = controlledMode ?? internalMode;

  useEffect(() => {
    if (controlledMode !== undefined) return;
    let cancelled = false;
    const query = !pendingNewSession && currentSessionPath
      ? `?sessionPath=${encodeURIComponent(currentSessionPath)}`
      : '';
    void hanaFetch(`/api/session-mode${query}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        const resolved = data?.mode === 'engineering' ? 'engineering' : 'lightweight';
        setInternalMode(resolved);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [controlledMode, currentSessionPath, pendingNewSession]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const selectMode = useCallback(async (nextMode: SessionMode) => {
    setOpen(false);
    if (nextMode === mode) return;
    try {
      const state = useStore.getState();
      const isPending = state.pendingNewSession === true;
      const sessionPath = isPending ? null : state.currentSessionPath;
      if (isPending) {
        const res = await hanaFetch('/api/preferences/session-mode-default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionMode: nextMode }),
        });
        const data = await res.json();
        const saved: SessionMode = data?.sessionMode === 'engineering' ? 'engineering' : 'lightweight';
        if (controlledMode === undefined) setInternalMode(saved);
        onChange?.(saved);
        return;
      }
      const res = await hanaFetch('/api/session-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: nextMode,
          pendingNewSession: false,
          ...(sessionPath ? { sessionPath } : {}),
        }),
      });
      const data = await res.json();
      const saved = (data?.mode === 'engineering' ? 'engineering' : 'lightweight') as SessionMode;
      if (controlledMode === undefined) setInternalMode(saved);
      onChange?.(saved);
    } catch (err) {
      console.error('[session-mode] select failed:', err);
    }
  }, [controlledMode, mode, onChange]);

  const label = t(sessionModeLabelKey(mode));

  return (
    <div
      className={`${styles['thinking-selector']} ${styles['plan-mode-selector']}${open ? ` ${styles.open}` : ''}`}
      ref={ref}
      data-session-mode-switcher={mode}
    >
      <button
        type="button"
        className={`${styles['plan-mode-btn']} ${mode === 'engineering' ? styles['plan-mode-operate'] : ''}`}
        title={label}
        aria-label={label}
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        disabled={locked}
      >
        <SessionModeIcon mode={mode} />
      </button>
      {open && (
        <div className={`${styles['thinking-dropdown']} ${styles['plan-mode-dropdown']}`}>
          {SESSION_MODES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              className={`${styles['thinking-option']} ${styles['plan-mode-option']}${candidate === mode ? ` ${styles.active}` : ''}`}
              onClick={() => void selectMode(candidate)}
            >
              <SessionModeIcon mode={candidate} />
              <span>{t(sessionModeLabelKey(candidate))}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
