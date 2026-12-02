/**
 * @vitest-environment jsdom
 */

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hanaFetchMock = vi.fn();
const showToastMock = vi.fn();

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

vi.mock('../../settings/api', () => ({
  hanaFetch: (url: string, opts?: RequestInit) => hanaFetchMock(url, opts),
}));

vi.mock('../../settings/helpers', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (key === 'settings.plugins.managePermissions') return `Manage permissions for ${params?.name || ''}`;
    if (key === 'settings.plugins.permissionsTitle') return `${params?.name || ''} Capabilities`;
    if (key === 'settings.plugins.permissionsSummary') return `Granted ${params?.granted || '0'}/${params?.total || '0'}`;
    if (key === 'settings.plugins.protocol11Badge') return 'Protocol 1.1';
    if (key === 'settings.plugins.permissionRiskHigh') return 'High';
    if (key === 'settings.plugins.permissionRiskMedium') return 'Medium';
    if (key === 'settings.plugins.permissionRiskLow') return 'Low';
    if (key === 'settings.plugins.permissionsClose') return 'Close';
    if (key === 'settings.plugins.permissionGroup.providers') return 'Providers & Bridge';
    if (key === 'settings.plugins.permissionGroup.network') return 'Network Access';
    return key;
  },
}));

import { useSettingsStore } from '../../settings/store';
import { PluginsTab } from '../../settings/tabs/PluginsTab';

describe('PluginsTab Protocol 1.1 per-plugin permissions UI (#10)', () => {
  beforeEach(() => {
    hanaFetchMock.mockReset();
    showToastMock.mockReset();
    useSettingsStore.setState({
      pluginAllowFullAccess: false,
      pluginDevToolsEnabled: false,
      pluginUserDir: '/tmp/plugins',
      showToast: showToastMock,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders grouped Protocol 1.1 capabilities, toggles decisions, and restores exact snapshot on PUT failure', async () => {
    let bridgeGranted = false;
    let failNextPut = false;

    hanaFetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === '/api/plugins?source=community') {
        return jsonResponse([
          {
            id: 'feishu-bridge',
            name: 'Feishu Bridge',
            version: '1.0.0',
            description: 'Feishu Bridge workstation plugin',
            status: 'loaded',
            protocolVersion: '1.1',
            execution: 'in-process',
            capabilities: ['app/bridge.provide', 'app/network.fetch'],
            source: 'community',
            trust: 'restricted',
            contributions: ['lifecycle'],
          },
        ]);
      }
      if (url === '/api/plugins/feishu-bridge/permissions' && (!opts || !opts.method || opts.method === 'GET')) {
        return jsonResponse({
          pluginId: 'feishu-bridge',
          pluginVersion: '1.0.0',
          capabilities: [
            {
              capability: 'app/bridge.provide',
              group: 'providers',
              risk: 'high',
              requiresRestartOnChange: false,
              summaryEn: 'Register a social-platform Bridge driver.',
              summaryZh: '注册社交平台 Bridge 驱动。',
              decision: bridgeGranted ? 'allowed' : null,
              granted: bridgeGranted,
              updatedAt: null,
            },
            {
              capability: 'app/network.fetch',
              group: 'network',
              risk: 'medium',
              requiresRestartOnChange: false,
              summaryEn: 'Make outbound HTTP requests.',
              summaryZh: '发起外部网络请求。',
              decision: null,
              granted: false,
              updatedAt: null,
            },
          ],
          pendingCapabilities: bridgeGranted ? ['app/network.fetch'] : ['app/bridge.provide', 'app/network.fetch'],
        });
      }
      if (url === '/api/plugins/feishu-bridge/permissions' && opts?.method === 'PUT') {
        if (failNextPut) {
          return jsonResponse({ error: 'simulated failure' }, false, 500);
        }
        const payload = JSON.parse(String(opts.body || '{}'));
        bridgeGranted = payload.decision === 'allowed';
        return jsonResponse({
          ok: true,
          capability: payload.capability,
          reloaded: payload.capability === 'app/bridge.provide',
          permissions: {
            pluginId: 'feishu-bridge',
            pluginVersion: '1.0.0',
            capabilities: [
              {
                capability: 'app/bridge.provide',
                group: 'providers',
                risk: 'high',
                requiresRestartOnChange: false,
                summaryEn: 'Register a social-platform Bridge driver.',
                summaryZh: '注册社交平台 Bridge 驱动。',
                decision: payload.decision,
                granted: bridgeGranted,
                updatedAt: '2026-12-02T00:00:00.000Z',
              },
              {
                capability: 'app/network.fetch',
                group: 'network',
                risk: 'medium',
                requiresRestartOnChange: false,
                summaryEn: 'Make outbound HTTP requests.',
                summaryZh: '发起外部网络请求。',
                decision: null,
                granted: false,
                updatedAt: null,
              },
            ],
            pendingCapabilities: bridgeGranted ? ['app/network.fetch'] : ['app/bridge.provide', 'app/network.fetch'],
          },
        });
      }
      return jsonResponse({});
    });

    render(<PluginsTab />);

    expect(await screen.findByText('Feishu Bridge')).toBeInTheDocument();
    expect(screen.getByText('Protocol 1.1')).toBeInTheDocument();

    const manageBtn = screen.getByRole('button', { name: 'Manage permissions for Feishu Bridge' });
    fireEvent.click(manageBtn);

    expect(await screen.findByText('Feishu Bridge Capabilities')).toBeInTheDocument();
    expect(screen.getByText('Providers & Bridge')).toBeInTheDocument();
    expect(screen.getByText('Network Access')).toBeInTheDocument();
    expect(screen.getByText('app/bridge.provide')).toBeInTheDocument();
    expect(screen.getByText('Granted 0/2')).toBeInTheDocument();

    // Find the toggle inside the app/bridge.provide capability row and click it to grant
    const findRowToggle = (capName: string) => {
      const capCode = screen.getByText(capName);
      let ancestor: HTMLElement | null = capCode.parentElement;
      let toggleBtn: HTMLButtonElement | null = null;
      while (ancestor && !toggleBtn) {
        toggleBtn = ancestor.querySelector('button.hana-toggle, button[role="switch"]') as HTMLButtonElement | null;
        ancestor = ancestor.parentElement;
      }
      return toggleBtn;
    };

    const bridgeToggle = findRowToggle('app/bridge.provide');
    expect(bridgeToggle).toBeTruthy();
    fireEvent.click(bridgeToggle!);

    await waitFor(() => {
      const putCall = hanaFetchMock.mock.calls.find(
        ([u, o]) => u === '/api/plugins/feishu-bridge/permissions' && o?.method === 'PUT',
      );
      expect(putCall).toBeTruthy();
      expect(JSON.parse(String(putCall![1].body))).toEqual({
        capability: 'app/bridge.provide',
        decision: 'allowed',
      });
    });

    expect(await screen.findByText('Granted 1/2')).toBeInTheDocument();

    // Simulate failed PUT on app/network.fetch -> rolls back cleanly to Granted 1/2 and shows error toast
    failNextPut = true;
    const netToggle = findRowToggle('app/network.fetch');
    expect(netToggle).toBeTruthy();
    fireEvent.click(netToggle!);

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('simulated failure'), 'error');
    });
    expect(screen.getByText('Granted 1/2')).toBeInTheDocument();
  });
});
