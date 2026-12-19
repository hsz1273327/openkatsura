/**
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const mocks = vi.hoisted(() => ({
  testConnection: vi.fn(),
  saveProvider: vi.fn(),
}));

vi.mock('../../onboarding-actions', () => ({
  describeOnboardingError: (_error: unknown, fallback: string) => fallback,
  testConnection: (...args: unknown[]) => mocks.testConnection(...args),
  saveProvider: (...args: unknown[]) => mocks.saveProvider(...args),
}));

import { ProviderStep } from '../ProviderStep';

describe('ProviderStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('t', (key: string) => key);
    vi.stubGlobal('i18n', { locale: 'en' });
    mocks.testConnection.mockResolvedValue({ ok: true, text: 'ok' });
    mocks.saveProvider.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('exposes universal core presets, merges plugin-registered local runtimes without API key, and saves', async () => {
    const goToStep = vi.fn();
    const onProviderReady = vi.fn();
    const hanaFetch = vi.fn(async (url: string) => {
      if (url === '/api/providers/summary') {
        return {
          ok: true,
          json: async () => ({
            providers: [
              {
                id: 'llama-cpp',
                name: 'llama.cpp (Local)',
                base_url: 'http://127.0.0.1:8080/v1',
                api: 'openai-completions',
                provider_class: 'local-runtime',
                plugin_id: 'provider-llama-cpp',
              },
            ],
          }),
        } as unknown as Response;
      }
      if (url === '/api/plugins') {
        return {
          ok: true,
          json: async () => ({
            plugins: [
              { id: 'provider-llama-cpp', name: 'llama.cpp', enabled: true, capabilities: ['app/provider.provide'] },
            ],
          }),
        } as unknown as Response;
      }
      return { ok: false, json: async () => ({}) } as unknown as Response;
    });

    render(
      <ProviderStep
        preview={false}
        hanaFetch={hanaFetch}
        agentId="hana-primary"
        verificationPlan={{ agentConfig: {}, preferenceModels: {}, requiredAgentSecretPaths: [] }}
        goToStep={goToStep}
        showError={vi.fn()}
        onProviderReady={onProviderReady}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('onboarding.provider.pluginInstalled')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider.selectPlaceholder' }));

    expect(screen.getByRole('button', { name: 'OpenAI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anthropic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Google Gemini' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'llama.cpp (Local)' })).toBeInTheDocument();

    // Select plugin-registered local runtime — no API key required
    fireEvent.click(screen.getByRole('button', { name: 'llama.cpp (Local)' }));
    expect(screen.queryByPlaceholderText('onboarding.provider.keyPlaceholder')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider.test' }));

    await waitFor(() => {
      expect(mocks.testConnection).toHaveBeenCalledWith(expect.objectContaining({
        providerUrl: 'http://127.0.0.1:8080/v1',
        providerApi: 'openai-completions',
        apiKey: '',
      }));
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'onboarding.provider.next' })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider.next' }));

    await waitFor(() => {
      expect(mocks.saveProvider).toHaveBeenCalledWith(expect.objectContaining({
        providerName: 'llama-cpp',
        providerUrl: 'http://127.0.0.1:8080/v1',
        providerApi: 'openai-completions',
        apiKey: '',
      }));
    });
    expect(onProviderReady).toHaveBeenCalledWith('llama-cpp', 'http://127.0.0.1:8080/v1', 'openai-completions', '');
    expect(goToStep).toHaveBeenCalledWith(3);
  });

  it('allows skipping provider setup directly to workspace step', () => {
    const goToStep = vi.fn();
    render(
      <ProviderStep
        preview={false}
        hanaFetch={vi.fn()}
        agentId="hana-primary"
        verificationPlan={{ agentConfig: {}, preferenceModels: {}, requiredAgentSecretPaths: [] }}
        goToStep={goToStep}
        showError={vi.fn()}
        onProviderReady={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider.skip' }));
    expect(goToStep).toHaveBeenCalledWith(4);
  });

  it('installs a provider plugin from marketplace and grants its capabilities in one click', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const hanaFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method, body: parsedBody });
      if (url === '/api/providers/summary') {
        return { ok: true, json: async () => ({ providers: [] }) } as unknown as Response;
      }
      if (url === '/api/plugins') {
        return { ok: true, json: async () => ({ plugins: [] }) } as unknown as Response;
      }
      if (url === '/api/plugins/marketplace') {
        return {
          ok: true,
          json: async () => ({
            plugins: [
              {
                id: 'katsura-provider-llama-cpp',
                name: 'llama.cpp (GGUF Local Runtime)',
                categories: ['provider', 'local-runtime'],
                permissions: ['app/provider.provide', 'app/network.fetch'],
                installed: false,
                canInstall: true,
              },
              {
                id: 'bridge-qq',
                name: 'QQ Bot Bridge',
                categories: ['bridge', 'im'],
                permissions: ['app/bridge.provide'],
                installed: false,
                canInstall: true,
              },
            ],
          }),
        } as unknown as Response;
      }
      if (url === '/api/plugins/marketplace/katsura-provider-llama-cpp/install' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ id: 'katsura-provider-llama-cpp' }) } as unknown as Response;
      }
      if (url === '/api/plugins/katsura-provider-llama-cpp/permissions' && init?.method === 'PUT') {
        return { ok: true, json: async () => ({ ok: true }) } as unknown as Response;
      }
      return { ok: false, json: async () => ({}) } as unknown as Response;
    });

    render(
      <ProviderStep
        preview={false}
        hanaFetch={hanaFetch}
        agentId="hana-primary"
        verificationPlan={{ agentConfig: {}, preferenceModels: {}, requiredAgentSecretPaths: [] }}
        goToStep={vi.fn()}
        showError={vi.fn()}
        onProviderReady={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('llama.cpp (GGUF Local Runtime)')).toBeInTheDocument();
    });
    // Non-provider marketplace plugins (like bridge-qq) must be filtered out
    expect(screen.queryByText('QQ Bot Bridge')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider.pluginInstall' }));

    await waitFor(() => {
      expect(calls).toContainEqual({
        url: '/api/plugins/marketplace/katsura-provider-llama-cpp/install',
        method: 'POST',
        body: {
          grantedCapabilities: ['app/provider.provide', 'app/network.fetch'],
        },
      });
    });
  });
});
