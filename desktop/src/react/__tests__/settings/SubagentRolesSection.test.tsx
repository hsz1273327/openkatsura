/**
 * @vitest-environment jsdom
 */

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hanaFetchMock = vi.fn();
const showToastMock = vi.fn();

function okResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

vi.mock('../../settings/api', () => ({
  hanaFetch: (url: string, opts?: RequestInit) => hanaFetchMock(url, opts),
}));

vi.mock('../../settings/helpers', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (!params) return key;
    return `${key}:${JSON.stringify(params)}`;
  },
}));

vi.mock('../../settings/store', () => {
  const state = { showToast: showToastMock };
  return {
    useSettingsStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
  };
});

describe('SubagentRolesSection (#45)', () => {
  const initialRoles = [
    {
      id: 'coding',
      name: 'Coding',
      description: 'Code changes and tests',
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

  const initialBackends = [
    {
      id: 'builtin',
      type: 'builtin',
      driverId: null,
      name: 'Built-in Pi (Server Bundled)',
      pluginId: null,
    },
    {
      id: 'cli:agy',
      type: 'cli',
      driverId: 'agy',
      name: 'Antigravity CLI (agy)',
      pluginId: 'headless-cli-agy',
      command: 'agy',
      outputParser: 'jsonl',
      hasHealthCheck: true,
    },
  ];

  beforeEach(() => {
    hanaFetchMock.mockReset();
    showToastMock.mockClear();
    hanaFetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === '/api/preferences/subagent-roles' && !opts?.method) {
        return okResponse({ roles: initialRoles });
      }
      if (url === '/api/preferences/subagent-roles/queues') {
        return okResponse({ queues: { disposed: false, totalActive: 0, totalQueued: 0, anchors: {} } });
      }
      if (url === '/api/subagent-backends') {
        return okResponse({ backends: initialBackends, drivers: [] });
      }
      if (url === '/api/subagent-backends/agy/probe' && opts?.method === 'POST') {
        return okResponse({
          probe: {
            driverId: 'agy',
            command: 'agy',
            available: true,
            version: 'agy 1.0.0',
            error: null,
            latencyMs: 15,
          },
        });
      }
      if (url === '/api/preferences/subagent-roles/coding' && opts?.method === 'PUT') {
        const body = JSON.parse(String(opts.body));
        return okResponse({
          roles: [{ ...initialRoles[0], ...body }],
        });
      }
      return okResponse({});
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('lists built-in Pi + CLI plugin backends, probes CLI driver, and binds a role to a CLI backend', async () => {
    const { SubagentRolesSection } = await import('../../settings/tabs/SubagentRolesSection');
    render(<SubagentRolesSection />);

    // Wait for role card and backend list to render
    expect(await screen.findByText('Coding')).toBeInTheDocument();
    expect(screen.getByText('Built-in Pi (Server Bundled)')).toBeInTheDocument();
    expect(screen.getByText('Antigravity CLI (agy)')).toBeInTheDocument();

    // Probe CLI backend
    fireEvent.click(screen.getByText('settings.subagentRoles.probeDriver'));
    expect(await screen.findByText(/agy 1\.0\.0/)).toBeInTheDocument();

    // Edit coding role and switch backend to cli:agy
    fireEvent.click(screen.getByText('settings.subagentRoles.edit'));
    const backendSelect = screen.getByLabelText('settings.subagentRoles.fieldBackend');
    fireEvent.change(backendSelect, { target: { value: 'cli' } });

    const driverSelect = screen.getByLabelText('settings.subagentRoles.fieldCliDriver');
    expect((driverSelect as HTMLSelectElement).value).toBe('agy');

    fireEvent.click(screen.getByText('settings.subagentRoles.save'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/subagent-roles/coding',
        expect.objectContaining({
          method: 'PUT',
        }),
      );
    });

    const putCall = hanaFetchMock.mock.calls.find(
      ([url, opts]) => url === '/api/preferences/subagent-roles/coding' && opts?.method === 'PUT',
    );
    const savedPayload = JSON.parse(String(putCall?.[1]?.body));
    expect(savedPayload.backend).toEqual({ type: 'cli', driverId: 'agy' });
  });
});
