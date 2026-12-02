/**
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const hanaFetchMock = vi.fn();

vi.mock('../../api', () => ({
  hanaFetch: (...args: unknown[]) => hanaFetchMock(...args),
}));

vi.mock('../../helpers', () => ({
  t: (key: string) => {
    if (key === 'settings.computerUse.experimentalWarning') {
      return 'Computer use 功能属于测试阶段，而且对模型性能要求较高，请在知晓所有风险后开启，目前已验证某些软件下不按预期工作，建议只是尝鲜。';
    }
    return key;
  },
}));

vi.mock('@/ui', () => ({
  Toggle: ({ on, onChange, disabled }: { on?: boolean; onChange?: (next: boolean) => void; disabled?: boolean }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => on !== undefined && onChange?.(!on)}
      data-testid={`computer-toggle-${on === undefined ? 'loading' : on ? 'on' : 'off'}`}
    >
      toggle
    </button>
  ),
  Button: ({ children, onClick, disabled }: { children?: React.ReactNode; onClick?: () => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  ConfirmDialog: ({
    open,
    title,
    children,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onCancel,
  }: {
    open: boolean;
    title: React.ReactNode;
    children: React.ReactNode;
    confirmLabel: React.ReactNode;
    cancelLabel: React.ReactNode;
    onConfirm: () => void;
    onCancel: () => void;
  }) => (
    open ? (
      <div role="dialog" aria-modal="true">
        <h2>{title}</h2>
        <div>{children}</div>
        <button type="button" onClick={onCancel}>{cancelLabel}</button>
        <button type="button" onClick={onConfirm}>{confirmLabel}</button>
      </div>
    ) : null
  ),
}));

import { ComputerUseSection } from '../ComputerUseSection';
import { useSettingsStore } from '../../store';

afterEach(() => {
  cleanup();
  hanaFetchMock.mockReset();
  useSettingsStore.setState({
    toastMessage: '',
    toastType: '',
    toastVisible: false,
    settingsSnapshot: {
      key: null,
      status: 'idle',
      data: null,
      error: null,
      requestId: 0,
      updatedAt: null,
    },
  } as any);
});

function jsonResponse(body: unknown) {
  return { json: async () => body } as Response;
}

describe('ComputerUseSection', () => {
  it('hydrates the enabled switch from the unified settings snapshot before refresh completes', async () => {
    let resolveLoad: (response: Response) => void = () => {};
    hanaFetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
      resolveLoad = resolve;
    }));
    useSettingsStore.setState({
      settingsSnapshot: {
        key: 'local:snapshot:agent-a',
        status: 'ready',
        error: null,
        requestId: 1,
        updatedAt: Date.now(),
        data: {
          preferences: {
            computerUse: {
              selectedProviderId: 'macos:cua',
              settings: { enabled: true, app_approvals: [] },
              status: {
                providers: [{ providerId: 'macos:cua', status: { available: true, permissions: [] } }],
                activeLease: null,
              },
            },
          },
        },
      },
    } as any);

    render(<ComputerUseSection />);

    expect(screen.getByTestId('computer-toggle-on')).toBeTruthy();
    expect(screen.queryByTestId('computer-toggle-loading')).toBeNull();

    resolveLoad(jsonResponse({
      selectedProviderId: 'macos:cua',
      settings: { enabled: true, app_approvals: [] },
      status: {
        providers: [{ providerId: 'macos:cua', status: { available: true, permissions: [] } }],
        activeLease: null,
      },
    }));
    await waitFor(() => expect(hanaFetchMock).toHaveBeenCalledWith('/api/preferences/computer-use'));
  });

  it('renders the experimental risk warning near the top of the Computer Use page', async () => {
    hanaFetchMock.mockResolvedValue(jsonResponse({
      selectedProviderId: 'macos:cua',
      settings: { enabled: false, app_approvals: [] },
      status: {
        providers: [{ providerId: 'macos:cua', status: { available: true, permissions: [] } }],
        activeLease: null,
      },
    }));

    render(<ComputerUseSection />);

    await waitFor(() => expect(hanaFetchMock).toHaveBeenCalledWith('/api/preferences/computer-use'));
    const warning = screen.getByTestId('computer-use-experimental-warning');

    expect(warning.textContent || '').toContain('Computer use 功能属于测试阶段');
    expect(warning.textContent || '').toContain('建议只是尝鲜');
  });

  it('shows a toast when requesting permissions fails', async () => {
    hanaFetchMock
      .mockResolvedValueOnce(jsonResponse({
        selectedProviderId: 'macos:cua',
        settings: { enabled: false, app_approvals: [] },
        status: {
          providers: [{ providerId: 'macos:cua', status: { available: false, reason: 'binary-not-found', permissions: [] } }],
          activeLease: null,
        },
      }))
      .mockRejectedValueOnce(new Error('hanaFetch /api/preferences/computer-use/request-permissions: 400 Bad Request'));

    render(<ComputerUseSection />);

    await waitFor(() => expect(hanaFetchMock).toHaveBeenCalledWith('/api/preferences/computer-use'));
    fireEvent.click(screen.getByText('settings.computerUse.requestPermissions'));

    await waitFor(() => {
      expect(useSettingsStore.getState().toastType).toBe('error');
      expect(useSettingsStore.getState().toastMessage).toContain('400 Bad Request');
    });
  });

  it('opens the first-time Linux authorization modal on enable and authorizes input when chosen', async () => {
    useSettingsStore.setState({ platformName: 'linux' } as never);
    const initialPayload = {
      selectedProviderId: 'linux:atspi',
      settings: {
        enabled: false,
        allow_linux_input_injection: false,
        linux_input_prompted: false,
        linux_portal_restore_token: null,
        app_approvals: [],
      },
      status: {
        enabled: false,
        platform: 'linux',
        providers: [],
        activeLease: null,
      },
    };
    const enabledPayload = {
      selectedProviderId: 'linux:atspi',
      settings: {
        enabled: true,
        allow_linux_input_injection: true,
        linux_input_prompted: true,
        linux_portal_restore_token: 'portal-token-1',
        app_approvals: [],
      },
      status: {
        enabled: true,
        platform: 'linux',
        providers: [{
          providerId: 'linux:atspi',
          status: {
            available: true,
            sessionType: 'wayland',
            inputAuthorized: true,
            diagnostics: {
              atspi: true,
              sessionType: 'wayland',
              portal: {
                connected: true,
                portalPresent: true,
                interfaces: ['org.freedesktop.portal.Screenshot', 'org.freedesktop.portal.RemoteDesktop'],
              },
              screenshotBackends: ['portal-screenshot'],
              inputBackends: ['portal-remotedesktop'],
            },
            permissions: [{ name: 'atspi', granted: true }, { name: 'input-injection', granted: true }],
          },
        }],
        activeLease: null,
      },
    };

    hanaFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/preferences/computer-use' && init?.method === 'PUT') {
        return jsonResponse({ ok: true, settings: enabledPayload.settings });
      }
      if (url === '/api/preferences/computer-use/request-permissions') {
        return jsonResponse({ ok: true, result: { providerId: 'linux:atspi', inputAuthorized: true } });
      }
      const calledPut = hanaFetchMock.mock.calls.some(([u, o]) => u === '/api/preferences/computer-use' && (o as RequestInit)?.method === 'PUT');
      return jsonResponse(calledPut ? enabledPayload : initialPayload);
    });

    render(<ComputerUseSection />);
    await waitFor(() => expect(screen.getAllByTestId('computer-toggle-off').length).toBe(2));

    // Click main Enable Computer Use toggle (first toggle)
    fireEvent.click(screen.getAllByTestId('computer-toggle-off')[0]);
    expect(screen.getByTestId('linux-auth-prompt-dialog')).toBeTruthy();

    // Confirm Authorize & Enable
    fireEvent.click(screen.getByText('settings.computerUse.linuxAuthAuthorizeAndEnable'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/computer-use',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            settings: {
              enabled: true,
              allow_linux_input_injection: true,
              linux_input_prompted: true,
            },
          }),
        }),
      );
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/computer-use/request-permissions',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            providerId: 'linux:atspi',
            prompt: true,
            requestInputInjection: true,
          }),
        }),
      );
      expect(screen.getByText(/AT-SPI:ok.*PortalScreenshot:ok.*PortalInput:ok.*restoreToken:saved/)).toBeTruthy();
    });
  });

  it('supports basic AT-SPI control without input injection from the Linux modal and dedicated revocation toggle', async () => {
    useSettingsStore.setState({ platformName: 'linux' } as never);
    let currentSettings = {
      enabled: false,
      allow_linux_input_injection: false,
      linux_input_prompted: false,
      linux_portal_restore_token: null as string | null,
      app_approvals: [],
    };
    hanaFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/preferences/computer-use' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body || '{}'));
        currentSettings = { ...currentSettings, ...(parsed.settings || {}) };
        return jsonResponse({ ok: true, settings: currentSettings });
      }
      if (url === '/api/preferences/computer-use/request-permissions') {
        return jsonResponse({ ok: true, result: { providerId: 'linux:atspi', inputAuthorized: true } });
      }
      return jsonResponse({
        selectedProviderId: 'linux:atspi',
        settings: currentSettings,
        status: {
          enabled: currentSettings.enabled,
          platform: 'linux',
          providers: currentSettings.enabled ? [{
            providerId: 'linux:atspi',
            status: {
              available: true,
              sessionType: 'wayland',
              inputAuthorized: currentSettings.allow_linux_input_injection,
              diagnostics: { hasAtspi: true, waylandDisplay: true, hasPortalScreenshot: true, hasPortalRemoteDesktop: true },
              permissions: [
                { name: 'atspi', granted: true },
                { name: 'input-injection', granted: currentSettings.allow_linux_input_injection },
              ],
            },
          }] : [],
          activeLease: null,
        },
      });
    });

    render(<ComputerUseSection />);
    await waitFor(() => expect(screen.getAllByTestId('computer-toggle-off').length).toBe(2));

    // Enable basic control only via first-time modal
    fireEvent.click(screen.getAllByTestId('computer-toggle-off')[0]);
    fireEvent.click(screen.getByText('settings.computerUse.linuxAuthEnableBasicOnly'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/computer-use',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            settings: {
              enabled: true,
              allow_linux_input_injection: false,
              linux_input_prompted: true,
            },
          }),
        }),
      );
    });
    expect(hanaFetchMock).not.toHaveBeenCalledWith('/api/preferences/computer-use/request-permissions', expect.anything());

    // Now turn on dedicated Linux input injection switch (second toggle)
    await waitFor(() => expect(screen.getByTestId('computer-toggle-on')).toBeTruthy());
    fireEvent.click(screen.getByTestId('computer-toggle-off'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/computer-use/request-permissions',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            providerId: 'linux:atspi',
            prompt: true,
            requestInputInjection: true,
          }),
        }),
      );
      expect(screen.getByText(/AT-SPI:ok.*PortalScreenshot:ok.*PortalInput:ok/)).toBeTruthy();
    });

    // Now revoke input injection via dedicated toggle (second of two ON toggles)
    await waitFor(() => expect(screen.getAllByTestId('computer-toggle-on').length).toBe(2));
    fireEvent.click(screen.getAllByTestId('computer-toggle-on')[1]);

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/computer-use',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            settings: {
              allow_linux_input_injection: false,
              linux_portal_restore_token: null,
              linux_input_prompted: true,
            },
          }),
        }),
      );
    });
  });

  it('displays dedicated queued executor status and waiting count when tasks are queued', async () => {
    hanaFetchMock.mockResolvedValue(jsonResponse({
      selectedProviderId: 'linux:atspi',
      executor: {
        executorId: 'computer-use-executor',
        busy: true,
        activeTask: { taskId: 'task-1', appName: 'Calculator', summary: 'Compute 2+2' },
        queueLength: 2,
      },
      settings: { enabled: true, allow_linux_input_injection: false, app_approvals: [] },
      status: {
        enabled: true,
        platform: 'linux',
        queue: { length: 2 },
        providers: [{ providerId: 'linux:atspi', status: { available: true, permissions: [] } }],
        activeLease: null,
      },
    }));

    render(<ComputerUseSection />);

    await waitFor(() => expect(screen.getByText('settings.computerUse.executorBusy')).toBeTruthy());
    expect(screen.getByText('Calculator · settings.computerUse.queueWaiting')).toBeTruthy();
  });

  it('does not show executor as ready when Computer Use is disabled or executor is missing', async () => {
    hanaFetchMock.mockResolvedValueOnce(jsonResponse({
      selectedProviderId: 'linux:atspi',
      executor: null,
      settings: { enabled: false, app_approvals: [] },
      status: { enabled: false, platform: 'linux', queue: { length: 0, waiters: [] }, providers: [], activeLease: null },
    }));

    const { rerender } = render(<ComputerUseSection />);
    await waitFor(() => expect(screen.getByText('settings.computerUse.executorDisabled')).toBeTruthy());
    expect(screen.queryByText('settings.computerUse.executorReady')).toBeNull();

    hanaFetchMock.mockResolvedValueOnce(jsonResponse({
      selectedProviderId: 'linux:atspi',
      executor: null,
      settings: { enabled: true, app_approvals: [] },
      status: {
        enabled: true,
        platform: 'linux',
        queue: { length: 0, waiters: [] },
        providers: [{ providerId: 'linux:atspi', status: { available: true, permissions: [] } }],
        activeLease: null,
      },
    }));

    rerender(<ComputerUseSection key="enabled-missing-executor" />);
    await waitFor(() => {
      expect(screen.getByText('settings.computerUse.executor')).toBeTruthy();
      expect(screen.getByText('settings.computerUse.unavailable')).toBeTruthy();
    });
    expect(screen.queryByText('settings.computerUse.executorReady')).toBeNull();
  });
});
