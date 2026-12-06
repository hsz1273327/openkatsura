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

import { SubagentRolesSection } from '../SubagentRolesSection';

const SAMPLE_ROLES = [
  {
    id: 'research',
    name: 'Researcher',
    description: 'Read-only explorer',
    systemPrompt: 'Explore safely.',
    access: 'read',
    toolFilter: null,
    builtinFilter: ['read', 'grep'],
    anchorStrategy: 'parallel',
    backend: { type: 'builtin' },
    builtin: true,
    enabled: true,
  },
  {
    id: 'coding',
    name: 'Coder',
    description: 'Serialized repo worker',
    systemPrompt: 'Write clean code.',
    access: 'write',
    toolFilter: null,
    builtinFilter: null,
    anchorStrategy: 'git-repo',
    backend: { type: 'builtin' },
    builtin: true,
    enabled: true,
  },
];

const SAMPLE_QUEUES = {
  anchors: {
    'git:/repos/openkatsura': {
      anchorKey: 'git:/repos/openkatsura',
      policy: 'keyed',
      maxConcurrency: 1,
      activeCount: 1,
      waitingCount: 2,
      holders: [{ taskId: 't1', role: 'coding', label: 'Fix tests' }],
      waiters: [
        { taskId: 't2', role: 'coding', label: 'Refactor' },
        { taskId: 't3', role: 'coding', label: 'Lint' },
      ],
    },
  },
  totalActive: 1,
  totalWaiting: 2,
  disposed: false,
};

describe('SubagentRolesSection', () => {
  beforeEach(() => {
    hanaFetchMock.mockReset();
    showToastMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders fetched roles and live anchor queue snapshot', async () => {
    hanaFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/preferences/subagent-roles') {
        return { ok: true, json: async () => ({ roles: SAMPLE_ROLES }) };
      }
      if (url === '/api/preferences/subagent-roles/queues') {
        return { ok: true, json: async () => ({ queues: SAMPLE_QUEUES }) };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<SubagentRolesSection />);

    await waitFor(() => {
      expect(screen.getByText('Researcher')).toBeTruthy();
      expect(screen.getByText('Coder')).toBeTruthy();
    });

    expect(screen.getByText('git:/repos/openkatsura')).toBeTruthy();
    expect(screen.getByText('settings.subagentRoles.queueSummary:active=1:waiting=2')).toBeTruthy();
  });

  it('creates a custom role via POST /api/preferences/subagent-roles', async () => {
    const createdRole = {
      id: 'reviewer',
      name: 'Reviewer',
      description: 'Code review specialist',
      systemPrompt: 'Review carefully.',
      access: 'read',
      toolFilter: null,
      builtinFilter: null,
      anchorStrategy: 'parallel',
      backend: { type: 'builtin' },
      builtin: false,
      enabled: true,
    };

    hanaFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/preferences/subagent-roles' && (!init || !init.method || init.method === 'GET')) {
        return { ok: true, json: async () => ({ roles: SAMPLE_ROLES }) };
      }
      if (url === '/api/preferences/subagent-roles/queues') {
        return { ok: true, json: async () => ({ queues: { anchors: {}, totalActive: 0, totalWaiting: 0, disposed: false } }) };
      }
      if (url === '/api/preferences/subagent-roles' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ role: createdRole, roles: [...SAMPLE_ROLES, createdRole] }) };
      }
      throw new Error(`Unexpected call: ${url} ${init?.method}`);
    });

    render(<SubagentRolesSection />);
    await waitFor(() => expect(screen.getByText('Researcher')).toBeTruthy());

    fireEvent.click(screen.getByText('settings.subagentRoles.addRole'));
    expect(screen.getByTestId('subagent-role-editor')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('e.g. reviewer'), { target: { value: 'reviewer' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. Code Reviewer'), { target: { value: 'Reviewer' } });
    const textarea = screen.getByTestId('subagent-role-editor').querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: 'Review carefully.' } });

    fireEvent.click(screen.getByText('settings.subagentRoles.save'));

    await waitFor(() => {
      expect(screen.getByText('Reviewer')).toBeTruthy();
    });
    expect(hanaFetchMock).toHaveBeenCalledWith(
      '/api/preferences/subagent-roles',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
