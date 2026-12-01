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
    } as any);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders Protocol 1.1 badge, loads plugin capabilities, and toggles explicit allowed/denied decisions', async () => {
    let bridgeGranted = false;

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
          ],
          pendingCapabilities: bridgeGranted ? [] : ['app/bridge.provide'],
        });
      }
      if (url === '/api/plugins/feishu-bridge/permissions' && opts?.method === 'PUT') {
        const payload = JSON.parse(String(opts.body || '{}'));
        bridgeGranted = payload.decision === 'allowed';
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
              decision: payload.decision,
              granted: bridgeGranted,
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
          ],
          pendingCapabilities: bridgeGranted ? [] : ['app/bridge.provide'],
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
    expect(screen.getByText('app/bridge.provide')).toBeInTheDocument();
    expect(screen.getByText('Granted 0/1')).toBeInTheDocument();

    // Find the toggle inside the capability row and click it to grant
    const capCode = screen.getByText('app/bridge.provide');
    let ancestor: HTMLElement | null = capCode.parentElement;
    let toggleBtn: HTMLButtonElement | null = null;
    while (ancestor && !toggleBtn) {
      toggleBtn = ancestor.querySelector('button.hana-toggle, button[role="switch"]') as HTMLButtonElement | null;
      ancestor = ancestor.parentElement;
    }
    expect(toggleBtn).toBeTruthy();
    fireEvent.click(toggleBtn!);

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

    expect(await screen.findByText('Granted 1/1')).toBeInTheDocument();
  });
});
