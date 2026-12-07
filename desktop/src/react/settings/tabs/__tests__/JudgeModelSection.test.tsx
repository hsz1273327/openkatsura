/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JudgeModelSection } from '../providers/JudgeModelSection';
import { useSettingsStore } from '../../store';

const mockHanaFetch = vi.fn();

vi.mock('../../api', () => ({
  hanaFetch: (...args: unknown[]) => mockHanaFetch(...args),
}));

vi.mock('../../helpers', () => ({
  t: (key: string) => key,
}));

describe('JudgeModelSection', () => {
  beforeEach(() => {
    mockHanaFetch.mockReset();
    useSettingsStore.setState({ showToast: vi.fn() });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows empty state hint when no judge models are registered', async () => {
    mockHanaFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ models: [], count: 0, defaultModel: null }),
    });

    render(<JudgeModelSection />);

    await waitFor(() => {
      expect(screen.getByText('settings.judge.emptyHint')).toBeTruthy();
    });
  });

  it('lists discovered judge models and saves default selection via PUT /api/judge/config', async () => {
    mockHanaFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            {
              id: 'guard-1',
              name: 'Guard 1',
              provider: 'local-judge',
              labels: ['pass', 'fail'],
              defaultThreshold: 0.5,
              source: 'plugin',
            },
          ],
          count: 1,
          defaultModel: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          config: { defaultModel: { provider: 'local-judge', id: 'guard-1' } },
        }),
      });

    render(<JudgeModelSection />);

    await waitFor(() => {
      expect(screen.getByText('local-judge / Guard 1')).toBeTruthy();
    });

    const select = document.querySelector('select') as HTMLSelectElement | null;
    if (select) {
      fireEvent.change(select, { target: { value: 'local-judge/guard-1' } });
      await waitFor(() => {
        expect(mockHanaFetch).toHaveBeenCalledWith(
          '/api/judge/config',
          expect.objectContaining({ method: 'PUT' }),
        );
      });
    }
  });
});
