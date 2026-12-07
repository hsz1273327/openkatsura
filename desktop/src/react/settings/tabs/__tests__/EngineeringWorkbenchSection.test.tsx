/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hanaFetchMock = vi.fn();
const showToastMock = vi.fn();

vi.mock('../../api', () => ({
  hanaFetch: (...args: unknown[]) => hanaFetchMock(...args),
}));

vi.mock('../../helpers', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (!params) return key;
    let out = key;
    for (const [k, v] of Object.entries(params)) {
      out += `:${k}=${v}`;
    }
    return out;
  },
}));

vi.mock('../../store', () => ({
  useSettingsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ showToast: showToastMock }),
}));

import { EngineeringWorkbenchSection } from '../EngineeringWorkbenchSection';

const SAMPLE_ADAPTERS = [
  { id: 'local', name: 'Local Task Board', builtin: true },
  { id: 'github', name: 'GitHub Issues', builtin: false, pluginId: 'openkatsura.tracker-github' },
];

const SAMPLE_BINDINGS = [
  {
    id: 'b-1',
    adapterId: 'local',
    projectKey: '/repos/openkatsura',
    displayName: 'OpenKatsura Local',
    config: { worktreeIsolation: true },
    hasCredentials: false,
  },
];

const SAMPLE_MILESTONES = [
  {
    id: 'ms-1',
    number: 5,
    title: 'Milestone 5',
    state: 'open',
    openIssues: 2,
    closedIssues: 3,
  },
];

const SAMPLE_ISSUES = [
  {
    id: 'iss-1',
    number: 50,
    title: 'Add Engineering Workbench panel',
    body: 'Render trackers, milestones, worktrees and diffs.',
    state: 'open',
    labels: ['agent:ready', 'role:coding'],
    milestone: { id: 'ms-1', number: 5, title: 'Milestone 5' },
  },
];

const SAMPLE_RUNS = [
  {
    runId: 'run-1',
    bindingId: 'b-1',
    adapterId: 'local',
    issueId: 'iss-1',
    issueNumber: 50,
    issueTitle: 'Add Engineering Workbench panel',
    roleId: 'coding',
    backendId: 'builtin',
    anchorKey: 'worktree:/tmp/wt-50',
    trigger: 'manual',
    status: 'completed',
    attempts: 1,
    startedAt: '2026-12-08T00:00:00Z',
    summary: 'Implemented EngineeringWorkbenchSection and tests.',
    artifactsCount: 2,
  },
];

function mockDefaultRoutes(overrides?: (url: string, init?: RequestInit) => unknown | undefined) {
  hanaFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const custom = overrides?.(url, init);
    if (custom !== undefined) return custom;

    if (url === '/api/work-trackers/adapters') {
      return { ok: true, json: async () => ({ adapters: SAMPLE_ADAPTERS, count: SAMPLE_ADAPTERS.length }) };
    }
    if (url === '/api/work-trackers/bindings' && (!init?.method || init.method === 'GET')) {
      return { ok: true, json: async () => ({ bindings: SAMPLE_BINDINGS, count: SAMPLE_BINDINGS.length }) };
    }
    if (url === '/api/work-trackers/dispatcher/status') {
      return { ok: true, json: async () => ({ paused: false, pausedBindings: [], activeRuns: 0, totalRuns: 1 }) };
    }
    if (url.startsWith('/api/work-trackers/dispatcher/runs')) {
      return { ok: true, json: async () => ({ runs: SAMPLE_RUNS, count: SAMPLE_RUNS.length }) };
    }
    if (url.startsWith('/api/work-trackers/bindings/b-1/issues') && (!init?.method || init.method === 'GET')) {
      return { ok: true, json: async () => ({ issues: SAMPLE_ISSUES, count: SAMPLE_ISSUES.length }) };
    }
    if (url.startsWith('/api/work-trackers/bindings/b-1/milestones')) {
      return { ok: true, json: async () => ({ milestones: SAMPLE_MILESTONES, count: SAMPLE_MILESTONES.length }) };
    }
    if (url.startsWith('/api/git/inspect')) {
      return {
        ok: true,
        json: async () => ({
          isGitRepo: true,
          repoPath: '/repos/openkatsura',
          repoRoot: '/repos/openkatsura',
          branch: 'main',
          headCommit: 'abcdef1234567890',
          dirty: true,
          ahead: 1,
          behind: 0,
          remoteUrl: 'https://github.com/hsz1273327/openkatsura.git',
        }),
      };
    }
    if (url.startsWith('/api/git/worktrees') && (!init?.method || init.method === 'GET')) {
      return {
        ok: true,
        json: async () => ({
          worktrees: [
            {
              path: '/repos/openkatsura',
              head: 'abcdef1234567890',
              branch: 'main',
              bare: false,
              detached: false,
              isMain: true,
              anchorKey: 'worktree:/repos/openkatsura',
            },
            {
              path: '/tmp/wt-50',
              head: 'abcdef1234567890',
              branch: 'task/issue-50',
              bare: false,
              detached: false,
              isMain: false,
              anchorKey: 'worktree:/tmp/wt-50',
            },
          ],
          count: 2,
        }),
      };
    }
    if (url.startsWith('/api/git/diff')) {
      return {
        ok: true,
        json: async () => ({
          repoRoot: '/repos/openkatsura',
          stat: '1 file changed',
          patch: 'diff --git a/README.md b/README.md\n+workbench',
          truncated: false,
          files: [{ status: 'M', path: 'README.md' }],
        }),
      };
    }
    if (url.startsWith('/api/git/pr-status')) {
      return {
        ok: true,
        json: async () => ({
          available: true,
          pr: {
            number: 84,
            title: 'feat(ui): Engineering Workbench',
            state: 'OPEN',
            url: 'https://github.com/hsz1273327/openkatsura/pull/84',
            checksSummary: { total: 5, passed: 5, failed: 0, pending: 0 },
          },
        }),
      };
    }
    throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`);
  });
}

describe('EngineeringWorkbenchSection', () => {
  beforeEach(() => {
    hanaFetchMock.mockReset();
    showToastMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders bound trackers, milestones, issues, and dispatcher stats', async () => {
    mockDefaultRoutes();
    render(<EngineeringWorkbenchSection />);

    await waitFor(() => {
      expect(screen.getByText('OpenKatsura Local')).toBeTruthy();
      expect(screen.getByText('Add Engineering Workbench panel')).toBeTruthy();
    });

    expect(screen.getByText('Milestone 5 (3/5)')).toBeTruthy();
    expect(screen.getByText('agent:ready')).toBeTruthy();
    expect(screen.getByText('settings.workbench.dispatcherStats:active=0:total=1')).toBeTruthy();
  });

  it('creates a tracker binding via POST /api/work-trackers/bindings', async () => {
    mockDefaultRoutes((url, init) => {
      if (url === '/api/work-trackers/bindings' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body.adapterId).toBe('github');
        expect(body.projectKey).toBe('hsz1273327/openkatsura');
        expect(body.credentials).toEqual({ token: 'ghp_test_token' });
        return {
          ok: true,
          json: async () => ({
            ok: true,
            binding: {
              id: 'b-2',
              adapterId: 'github',
              projectKey: 'hsz1273327/openkatsura',
              displayName: 'GitHub Repo',
              hasCredentials: true,
            },
          }),
        };
      }
      return undefined;
    });

    render(<EngineeringWorkbenchSection />);
    await waitFor(() => expect(screen.getByText('OpenKatsura Local')).toBeTruthy());

    fireEvent.click(screen.getByText('settings.workbench.addBinding'));
    expect(screen.getByTestId('workbench-binding-editor')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('settings.workbench.fieldAdapter'), {
      target: { value: 'github' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.workbench.placeholderProjectKey'), {
      target: { value: 'hsz1273327/openkatsura' },
    });
    fireEvent.change(screen.getByPlaceholderText('ghp_... / token'), {
      target: { value: 'ghp_test_token' },
    });

    fireEvent.click(screen.getByText('settings.workbench.save'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith('settings.workbench.bindingCreated', 'success');
    });
  });

  it('dispatches an open issue and renders run summary in Runs tab', async () => {
    mockDefaultRoutes((url, init) => {
      if (url === '/api/work-trackers/dispatcher/dispatch' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({ bindingId: 'b-1', issueId: 'iss-1' });
        return { ok: true, json: async () => ({ ok: true, run: SAMPLE_RUNS[0] }) };
      }
      return undefined;
    });

    render(<EngineeringWorkbenchSection />);
    await waitFor(() => expect(screen.getByText('Add Engineering Workbench panel')).toBeTruthy());

    fireEvent.click(screen.getByText('settings.workbench.dispatch'));
    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith('settings.workbench.dispatchedToast', 'success');
    });

    fireEvent.click(screen.getByRole('tab', { name: /settings\.workbench\.tabRuns/ }));
    await waitFor(() => {
      expect(screen.getByText('Implemented EngineeringWorkbenchSection and tests.')).toBeTruthy();
      expect(screen.getByText('settings.workbench.artifactsCount:count=2')).toBeTruthy();
    });
  });

  it('inspects git worktrees, PR status, diff preview, and creates a worktree', async () => {
    mockDefaultRoutes((url, init) => {
      if (url === '/api/git/worktrees' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({
          repoPath: '/repos/openkatsura',
          taskId: 'issue-50',
          branchName: 'feat/issue-50',
        });
        return { ok: true, json: async () => ({ ok: true, worktree: { path: '/tmp/wt-50b', branch: 'feat/issue-50' } }) };
      }
      return undefined;
    });

    render(<EngineeringWorkbenchSection />);
    await waitFor(() => expect(screen.getByText('OpenKatsura Local')).toBeTruthy());

    fireEvent.click(screen.getByRole('tab', { name: /settings\.workbench\.tabGit/ }));

    await waitFor(() => {
      expect(screen.getByText('PR #84 (OPEN)')).toBeTruthy();
      expect(screen.getByText('CI 5/5')).toBeTruthy();
      expect(screen.getByText('worktree:/tmp/wt-50')).toBeTruthy();
      expect(screen.getByText('M README.md')).toBeTruthy();
    });

    fireEvent.change(screen.getByPlaceholderText('settings.workbench.worktreeTaskIdPlaceholder'), {
      target: { value: 'issue-50' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.workbench.worktreeBranchPlaceholder'), {
      target: { value: 'feat/issue-50' },
    });
    fireEvent.click(screen.getByText('settings.workbench.createWorktree'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith('settings.workbench.worktreeCreated', 'success');
    });
  });

  it('removes a non-main worktree safely with force: false', async () => {
    mockDefaultRoutes((url, init) => {
      if (url === '/api/git/worktrees' && init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({
          repoPath: '/repos/openkatsura',
          worktreePath: '/tmp/wt-50',
          force: false,
        });
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return undefined;
    });

    render(<EngineeringWorkbenchSection />);
    await waitFor(() => expect(screen.getByText('OpenKatsura Local')).toBeTruthy());

    fireEvent.click(screen.getByRole('tab', { name: /settings\.workbench\.tabGit/ }));
    await waitFor(() => expect(screen.getByText('worktree:/tmp/wt-50')).toBeTruthy());

    fireEvent.click(screen.getByText('settings.workbench.remove'));
    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith('settings.workbench.worktreeRemoved', 'success');
    });
  });
});
