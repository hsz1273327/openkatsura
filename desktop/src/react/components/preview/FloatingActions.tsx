import { useCallback, useEffect, useRef, useState } from 'react';
import styles from './FloatingActions.module.css';
import { useI18n } from '../../hooks/use-i18n';
import { useStore } from '../../stores';
import { Tooltip } from '../../ui';
import type { RemoteContentRef } from '../../types';

interface Props {
  content: string;
  filePath?: string;
  contentType?: string;
  language?: string | null;
  remoteContentRef?: RemoteContentRef | null;
  showMarkdownPreviewToggle?: boolean;
  markdownPreviewActive?: boolean;
  onToggleMarkdownPreview?: () => void;
}

export function FloatingActions({
  content,
  filePath,
  showMarkdownPreviewToggle = false,
  markdownPreviewActive = false,
  onToggleMarkdownPreview,
}: Props) {
  const [copyLabel, setCopyLabel] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { t } = useI18n();

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(content).then(() => {
      const _t = window.t ?? ((p: string) => p);
      setCopyLabel(_t('attach.copied'));
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopyLabel(null), 1500);
    });
  }, [content]);

  const floatingActionsClassName = [
    styles.floatingActions,
    copyLabel ? styles.floatingActionsPinned : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={floatingActionsClassName} data-react-managed>
      <div className={styles.floatingActionsSurface}>
        <button className={styles.actionBtn} onClick={handleCopy}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          <span>{copyLabel ?? t('attach.copy')}</span>
        </button>
        {filePath && (
          <Tooltip content={t('preview.fileHistory')} placement="top" align="end">
            {({ ref, ...tooltipProps }) => (
              <button
                ref={(node) => ref(node)}
                className={styles.actionBtn}
                onClick={() => useStore.getState().openFileHistoryForAbsolutePath(filePath)}
                aria-label={t('preview.fileHistory')}
                {...tooltipProps}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M12 7v5l3 3" />
                </svg>
              </button>
            )}
          </Tooltip>
        )}
        {showMarkdownPreviewToggle && (
          <Tooltip content={t(markdownPreviewActive ? 'preview.exitMarkdownPreview' : 'preview.markdownPreview')} placement="top" align="end">
            {({ ref, ...tooltipProps }) => (
              <button
                ref={(node) => ref(node)}
                className={`${styles.actionBtn}${markdownPreviewActive ? ` ${styles.actionBtnActive}` : ''}`}
                onClick={onToggleMarkdownPreview}
                aria-label={t('preview.markdownPreview')}
                {...tooltipProps}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </button>
            )}
          </Tooltip>
        )}
      </div>
    </div>
  );
}
