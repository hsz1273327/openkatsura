import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { hanaFetch } from '../../hooks/use-hana-fetch';
import { useStore } from '../../stores';
import styles from './SwarmBoardPanel.module.css';

export interface SwarmSummaryDto {
  swarmId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  totalTurnsUsed: number;
  memberCounts: {
    total: number;
    working: number;
    waiting: number;
    stopped: number;
    killed: number;
  };
  messageCount: number;
  activeWorkers: string[];
  pendingWakeups: number;
}

export interface SwarmMemberDto {
  name: string;
  role: 'coordinator' | 'worker';
  roleProfileId: string | null;
  state: 'waiting' | 'working' | 'stopped' | 'killed';
  model: string | null;
  backendId: string | null;
  workspaceMode: 'inherit' | 'share' | 'branch';
  workspacePath: string | null;
  turnsUsed: number;
  maxTurns: number;
  brief: string;
}

export interface SwarmMessageDto {
  seq: number;
  id: string;
  swarmId: string;
  author: string;
  kind: 'post' | 'brief' | 'status' | 'system' | 'intervention';
  content: string;
  mentions: string[];
  replyToSeq: number | null;
  createdAt: string;
}

export interface SwarmArtifactTimelineDto {
  seq: number;
  workerName: string;
  taskId: string | null;
  createdAt: string;
  artifact: {
    kind: string;
    label: string;
    path?: string | null;
    content?: string | null;
    mimeType?: string | null;
  };
}

export interface SwarmSnapshotDto {
  swarmId: string;
  title: string;
  roster: {
    swarmId: string;
    title: string;
    totalTurnsUsed: number;
    members: SwarmMemberDto[];
  };
  messages: SwarmMessageDto[];
  artifacts: SwarmArtifactTimelineDto[];
  activeWorkers: string[];
  pendingWakeups: number;
}

const MENTION_TOKEN_RE = /(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})(?=$|[^a-zA-Z0-9_-])(?!\.[a-zA-Z0-9])/g;

function renderHighlightedMentions(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  MENTION_TOKEN_RE.lastIndex = 0;

  while ((match = MENTION_TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const token = match[1];
    const prevChar = start > 0 ? text[start - 1] : '';
    if (prevChar && /[a-zA-Z0-9._-]/.test(prevChar)) {
      continue;
    }
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start));
    }
    parts.push(
      <span key={`${start}-${token}`} className={styles.mention}>
        {token}
      </span>,
    );
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function stateBadgeClass(state: SwarmMemberDto['state']): string {
  switch (state) {
    case 'working':
      return `${styles.stateBadge} ${styles.stateWorking}`;
    case 'waiting':
      return `${styles.stateBadge} ${styles.stateWaiting}`;
    case 'stopped':
      return `${styles.stateBadge} ${styles.stateStopped}`;
    case 'killed':
      return `${styles.stateBadge} ${styles.stateKilled}`;
  }
}

export function SwarmBoardPanel() {
  const swarmRevision = useStore(s => s.swarmRevision);
  const t = window.t ?? ((p: string) => p);

  const [swarms, setSwarms] = useState<SwarmSummaryDto[]>([]);
  const [selectedSwarmId, setSelectedSwarmId] = useState<string>('');
  const [snapshot, setSnapshot] = useState<SwarmSnapshotDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [composerText, setComposerText] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [busyWorker, setBusyWorker] = useState<string | null>(null);

  const fetchSwarmList = useCallback(async () => {
    try {
      const res = await hanaFetch('/api/swarms');
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { swarms?: SwarmSummaryDto[] };
      const list = Array.isArray(data.swarms) ? data.swarms : [];
      setSwarms(list);
      setSelectedSwarmId(prev => {
        if (prev && list.some(item => item.swarmId === prev)) return prev;
        return list[0]?.swarmId || '';
      });
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchSnapshot = useCallback(async (swarmId: string) => {
    if (!swarmId) {
      setSnapshot(null);
      return;
    }
    try {
      const res = await hanaFetch(`/api/swarms/${encodeURIComponent(swarmId)}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { swarm?: SwarmSnapshotDto };
      setSnapshot(data.swarm || null);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void fetchSwarmList();
  }, [fetchSwarmList, swarmRevision]);

  useEffect(() => {
    if (selectedSwarmId) {
      void fetchSnapshot(selectedSwarmId);
    } else {
      setSnapshot(null);
    }
  }, [selectedSwarmId, fetchSnapshot, swarmRevision]);

  const workers = useMemo(
    () => (snapshot?.roster.members || []).filter(m => m.role === 'worker'),
    [snapshot],
  );

  const handleRefresh = useCallback(() => {
    void fetchSwarmList();
    if (selectedSwarmId) {
      void fetchSnapshot(selectedSwarmId);
    }
  }, [fetchSwarmList, fetchSnapshot, selectedSwarmId]);

  const handleInsertMention = useCallback((workerName: string) => {
    const token = `@${workerName} `;
    setComposerText(prev => (prev.trim().length === 0 ? token : `${prev.trimEnd()} ${token}`));
  }, []);

  const handleSendMessage = useCallback(async () => {
    const trimmed = composerText.trim();
    if (!trimmed || !selectedSwarmId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await hanaFetch(`/api/swarms/${encodeURIComponent(selectedSwarmId)}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: 'user',
          kind: 'intervention',
          content: trimmed,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      setComposerText('');
      await fetchSnapshot(selectedSwarmId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [composerText, selectedSwarmId, submitting, fetchSnapshot]);

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void handleSendMessage();
      }
    },
    [handleSendMessage],
  );

  const handleWorkerAction = useCallback(
    async (workerName: string, action: 'stop' | 'kill') => {
      if (!selectedSwarmId || busyWorker) return;
      setBusyWorker(workerName);
      setError(null);
      try {
        const res = await hanaFetch(
          `/api/swarms/${encodeURIComponent(selectedSwarmId)}/workers/${encodeURIComponent(workerName)}/${action}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ reason: `User triggered ${action} from Swarm panel` }),
          },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        await fetchSnapshot(selectedSwarmId);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyWorker(null);
      }
    },
    [selectedSwarmId, busyWorker, fetchSnapshot],
  );

  if (loading && swarms.length === 0) {
    return (
      <div className={styles.panel}>
        <div className={styles.emptyState}>{t('rightWorkspace.swarm.loading')}</div>
      </div>
    );
  }

  if (swarms.length === 0) {
    return (
      <div className={styles.panel}>
        <div className={styles.emptyState}>
          <div>{t('rightWorkspace.swarm.emptyTitle')}</div>
          <div>{t('rightWorkspace.swarm.emptyHint')}</div>
          <button type="button" className={styles.iconBtn} onClick={handleRefresh}>
            {t('rightWorkspace.swarm.refresh')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.panel} data-testid="swarm-board-panel">
      <div className={styles.toolbar}>
        <select
          className={styles.select}
          aria-label={t('rightWorkspace.swarm.selectLabel')}
          value={selectedSwarmId}
          onChange={e => setSelectedSwarmId(e.target.value)}
        >
          {swarms.map(item => (
            <option key={item.swarmId} value={item.swarmId}>
              {item.title || item.swarmId}
            </option>
          ))}
        </select>
        <button type="button" className={styles.iconBtn} onClick={handleRefresh}>
          {t('rightWorkspace.swarm.refresh')}
        </button>
      </div>

      {error && (
        <div className={styles.errorBanner} role="alert">
          {error}
        </div>
      )}

      {snapshot && (
        <>
          <div className={styles.goalCard}>
            <div className={styles.goalTitle}>{snapshot.title || snapshot.swarmId}</div>
            <div className={styles.goalMeta}>
              <span>{t('rightWorkspace.swarm.workersCount', { count: workers.length })}</span>
              <span>{t('rightWorkspace.swarm.turnsCount', { count: snapshot.roster.totalTurnsUsed })}</span>
              <span>{t('rightWorkspace.swarm.messagesCount', { count: snapshot.messages.length })}</span>
            </div>
          </div>

          <div className={styles.scrollArea}>
            <section className={styles.section} aria-label={t('rightWorkspace.swarm.rosterTitle')}>
              <div className={styles.sectionHeader}>
                <span>{t('rightWorkspace.swarm.rosterTitle')}</span>
                <span>{workers.length}</span>
              </div>
              {workers.length === 0 ? (
                <div className={styles.workerMeta}>{t('rightWorkspace.swarm.noWorkers')}</div>
              ) : (
                <div className={styles.rosterList}>
                  {workers.map(worker => (
                    <div key={worker.name} className={styles.workerCard} data-worker-name={worker.name}>
                      <div className={styles.workerTop}>
                        <div className={styles.workerIdentity}>
                          <button
                            type="button"
                            className={styles.workerMentionBtn}
                            onClick={() => handleInsertMention(worker.name)}
                            title={t('rightWorkspace.swarm.mentionHint')}
                          >
                            @{worker.name}
                          </button>
                          <span className={stateBadgeClass(worker.state)}>
                            {t(`rightWorkspace.swarm.state.${worker.state}`)}
                          </span>
                        </div>
                        <div className={styles.workerActions}>
                          {(worker.state === 'working' || worker.state === 'waiting') && (
                            <button
                              type="button"
                              className={styles.actionBtn}
                              disabled={busyWorker === worker.name}
                              onClick={() => void handleWorkerAction(worker.name, 'stop')}
                            >
                              {t('rightWorkspace.swarm.actions.pause')}
                            </button>
                          )}
                          {worker.state !== 'killed' && (
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                              disabled={busyWorker === worker.name}
                              onClick={() => void handleWorkerAction(worker.name, 'kill')}
                            >
                              {t('rightWorkspace.swarm.actions.kill')}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className={styles.workerMeta}>
                        {worker.roleProfileId && <span>{worker.roleProfileId}</span>}
                        {worker.model && <span>{worker.model}</span>}
                        <span>{worker.workspaceMode}</span>
                        <span>
                          {worker.turnsUsed}/{worker.maxTurns}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className={styles.section} aria-label={t('rightWorkspace.swarm.boardTitle')}>
              <div className={styles.sectionHeader}>
                <span>{t('rightWorkspace.swarm.boardTitle')}</span>
                <span>{snapshot.messages.length}</span>
              </div>
              {snapshot.messages.length === 0 ? (
                <div className={styles.workerMeta}>{t('rightWorkspace.swarm.noMessages')}</div>
              ) : (
                <div className={styles.boardList}>
                  {snapshot.messages.map(msg => (
                    <article
                      key={msg.id}
                      className={`${styles.messageCard}${msg.kind === 'intervention' ? ` ${styles.messageIntervention}` : ''}`}
                    >
                      <div className={styles.messageHeader}>
                        <span className={styles.messageAuthor}>
                          #{msg.seq} {msg.author}
                        </span>
                        <span className={styles.kindTag}>{msg.kind}</span>
                      </div>
                      <div className={styles.messageBody}>{renderHighlightedMentions(msg.content)}</div>
                    </article>
                  ))}
                </div>
              )}
            </section>

            <section className={styles.section} aria-label={t('rightWorkspace.swarm.artifactsTitle')}>
              <div className={styles.sectionHeader}>
                <span>{t('rightWorkspace.swarm.artifactsTitle')}</span>
                <span>{snapshot.artifacts.length}</span>
              </div>
              {snapshot.artifacts.length === 0 ? (
                <div className={styles.workerMeta}>{t('rightWorkspace.swarm.noArtifacts')}</div>
              ) : (
                <div className={styles.artifactList}>
                  {snapshot.artifacts.map((entry, idx) => (
                    <div key={`${entry.seq}-${entry.artifact.label}-${idx}`} className={styles.artifactItem}>
                      <div className={styles.artifactTitle}>
                        <span>{entry.artifact.label}</span>
                        <span className={styles.kindTag}>{entry.artifact.kind}</span>
                      </div>
                      <div className={styles.artifactPath}>
                        @{entry.workerName}
                        {entry.artifact.path ? ` · ${entry.artifact.path}` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <div className={styles.composer}>
            <textarea
              className={styles.composerInput}
              placeholder={t('rightWorkspace.swarm.composerPlaceholder')}
              aria-label={t('rightWorkspace.swarm.composerPlaceholder')}
              value={composerText}
              onChange={e => setComposerText(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              disabled={submitting}
            />
            <button
              type="button"
              className={styles.sendBtn}
              disabled={submitting || composerText.trim().length === 0}
              onClick={() => void handleSendMessage()}
            >
              {t('rightWorkspace.swarm.send')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
