// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SwarmBoardPanel } from '../../components/right-workspace/SwarmBoardPanel';
import { hanaFetch } from '../../hooks/use-hana-fetch';
import { handleAppEvent } from '../../services/app-event-actions';
import { useStore } from '../../stores';

vi.mock('../../hooks/use-hana-fetch', () => ({
  hanaFetch: vi.fn(),
}));

const tMap: Record<string, string> = {
  'rightWorkspace.swarm.loading': 'Loading Swarm...',
  'rightWorkspace.swarm.emptyTitle': 'No active Swarm yet',
  'rightWorkspace.swarm.emptyHint': 'Start a Swarm from Engineering Mode or via the Coordinator swarm tool.',
  'rightWorkspace.swarm.selectLabel': 'Select Swarm',
  'rightWorkspace.swarm.refresh': 'Refresh',
  'rightWorkspace.swarm.workersCount': '{count} workers',
  'rightWorkspace.swarm.turnsCount': '{count} turns',
  'rightWorkspace.swarm.messagesCount': '{count} posts',
  'rightWorkspace.swarm.rosterTitle': 'Roster',
  'rightWorkspace.swarm.noWorkers': 'No workers spawned yet.',
  'rightWorkspace.swarm.mentionHint': 'Insert @mention into composer',
  'rightWorkspace.swarm.boardTitle': 'Shared Board',
  'rightWorkspace.swarm.noMessages': 'No board messages yet.',
  'rightWorkspace.swarm.artifactsTitle': 'Artifacts Timeline',
  'rightWorkspace.swarm.noArtifacts': 'No artifacts or previews captured yet.',
  'rightWorkspace.swarm.composerPlaceholder': 'Post to the board (use @name or @all)...',
  'rightWorkspace.swarm.send': 'Post',
  'rightWorkspace.swarm.state.working': 'Working',
  'rightWorkspace.swarm.state.waiting': 'Waiting',
  'rightWorkspace.swarm.state.stopped': 'Stopped',
  'rightWorkspace.swarm.state.killed': 'Killed',
  'rightWorkspace.swarm.actions.pause': 'Pause',
  'rightWorkspace.swarm.actions.kill': 'Kill',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('SwarmBoardPanel (Milestone #6 · #55)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.t = ((key: string, vars?: Record<string, unknown>) => {
      let template = tMap[key] || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          template = template.replace(`{${k}}`, String(v));
        }
      }
      return template;
    }) as typeof window.t;
    useStore.setState({ swarmRevision: 0 } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty state when no active swarms exist', async () => {
    vi.mocked(hanaFetch).mockResolvedValueOnce(jsonResponse({ swarms: [], count: 0 }));

    render(<SwarmBoardPanel />);

    await waitFor(() => {
      expect(screen.getByText('No active Swarm yet')).toBeInTheDocument();
    });
  });

  it('renders goal, live roster, @mention highlights, artifact timeline, and supports human intervention & worker actions', async () => {
    const mockFetch = vi.mocked(hanaFetch);
    const snapshot = {
      swarmId: 'eng-swarm-1',
      title: 'Auth Refactor Swarm',
      roster: {
        swarmId: 'eng-swarm-1',
        title: 'Auth Refactor Swarm',
        totalTurnsUsed: 3,
        members: [
          {
            name: 'coordinator',
            role: 'coordinator',
            roleProfileId: 'coordinator',
            state: 'waiting',
            model: 'claude-sonnet-4',
            backendId: null,
            workspaceMode: 'inherit',
            workspacePath: null,
            turnsUsed: 0,
            maxTurns: 9999,
            brief: 'Swarm coordinator',
          },
          {
            name: 'coder',
            role: 'worker',
            roleProfileId: 'coding',
            state: 'working',
            model: 'qwen4-35b-a3b',
            backendId: 'builtin:pi',
            workspaceMode: 'branch',
            workspacePath: '/tmp/wt/coder',
            turnsUsed: 2,
            maxTurns: 24,
            brief: 'Patch auth middleware',
          },
          {
            name: 'reviewer',
            role: 'worker',
            roleProfileId: 'research',
            state: 'waiting',
            model: 'claude-sonnet-4',
            backendId: 'builtin:pi',
            workspaceMode: 'inherit',
            workspacePath: '/tmp/repo',
            turnsUsed: 1,
            maxTurns: 24,
            brief: 'Review diffs',
          },
        ],
      },
      messages: [
        {
          seq: 1,
          id: 'm1',
          swarmId: 'eng-swarm-1',
          author: 'coder',
          kind: 'post',
          content: 'Patched token check. @reviewer please verify edge cases.',
          mentions: ['reviewer'],
          replyToSeq: null,
          createdAt: '2026-12-19T12:00:00.000Z',
        },
      ],
      artifacts: [
        {
          seq: 1,
          workerName: 'coder',
          taskId: 't1',
          createdAt: '2026-12-19T12:00:00.000Z',
          artifact: {
            kind: 'diff',
            label: 'auth-middleware.patch',
            path: 'core/auth.ts',
          },
        },
      ],
      activeWorkers: ['coder'],
      pendingWakeups: 0,
    };

    mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/swarms') {
        return jsonResponse({
          swarms: [
            {
              swarmId: 'eng-swarm-1',
              title: 'Auth Refactor Swarm',
              createdAt: '2026-12-19T12:00:00.000Z',
              updatedAt: '2026-12-19T12:01:00.000Z',
              totalTurnsUsed: 3,
              memberCounts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 },
              messageCount: 1,
              activeWorkers: ['coder'],
              pendingWakeups: 0,
            },
          ],
          count: 1,
        });
      }
      if (url === '/api/swarms/eng-swarm-1' && (!init || !init.method || init.method === 'GET')) {
        return jsonResponse({ swarm: snapshot });
      }
      if (url === '/api/swarms/eng-swarm-1/messages' && init?.method === 'POST') {
        return jsonResponse({ ok: true }, 201);
      }
      if (url === '/api/swarms/eng-swarm-1/workers/coder/stop' && init?.method === 'POST') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    });

    render(<SwarmBoardPanel />);

    // Renders goal, roster, highlighted @mention, and artifact timeline
    await waitFor(() => {
      expect(screen.getByTestId('swarm-board-panel')).toBeInTheDocument();
      expect(screen.getByText('2 workers')).toBeInTheDocument();
    });
    expect(screen.getByText('Working')).toBeInTheDocument();
    expect(screen.getByText('auth-middleware.patch')).toBeInTheDocument();
    const highlightedMentions = screen.getAllByText('@reviewer');
    expect(highlightedMentions.length).toBeGreaterThanOrEqual(2); // roster button + highlighted board token

    // Clicking @coder inserts mention into composer, and posting sends intervention
    fireEvent.click(screen.getByRole('button', { name: '@coder' }));
    const composer = screen.getByPlaceholderText('Post to the board (use @name or @all)...') as HTMLTextAreaElement;
    expect(composer.value).toBe('@coder ');

    fireEvent.change(composer, { target: { value: '@coder please add a regression test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/swarms/eng-swarm-1/messages',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Clicking Pause triggers worker stop endpoint
    const pauseButtons = screen.getAllByRole('button', { name: 'Pause' });
    fireEvent.click(pauseButtons[0]);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/swarms/eng-swarm-1/workers/coder/stop',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Real-time swarm:event app_event bumps swarmRevision and triggers live refresh
    const callsBefore = mockFetch.mock.calls.length;
    handleAppEvent('swarm:event', { type: 'swarm_board_message', swarmId: 'eng-swarm-1' });
    await waitFor(() => {
      expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });
});
