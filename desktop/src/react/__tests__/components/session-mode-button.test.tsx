/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hanaFetchMock = vi.fn();
const storeState = {
  currentSessionPath: '/sessions/s1.jsonl' as string | null,
  pendingNewSession: false,
};

vi.mock('../../hooks/use-hana-fetch', () => ({
  hanaFetch: (...args: unknown[]) => hanaFetchMock(...args),
}));

vi.mock('../../hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../../stores', () => ({
  useStore: Object.assign(
    (selector: (s: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState },
  ),
}));

import { SessionModeButton } from '../../components/input/SessionModeButton';

describe('SessionModeButton', () => {
  beforeEach(() => {
    hanaFetchMock.mockReset();
    storeState.currentSessionPath = '/sessions/s1.jsonl';
    storeState.pendingNewSession = false;
  });

  afterEach(() => {
    cleanup();
  });

  it('switches an active session from lightweight to engineering via POST /api/session-mode', async () => {
    hanaFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, mode: 'engineering', sessionMode: 'engineering' }),
    });
    const onChange = vi.fn();

    render(<SessionModeButton mode="lightweight" onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'input.sessionModeLightweight' }));
    fireEvent.click(screen.getByText('input.sessionModeEngineering'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/session-mode',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            mode: 'engineering',
            pendingNewSession: false,
            sessionPath: '/sessions/s1.jsonl',
          }),
        }),
      );
      expect(onChange).toHaveBeenCalledWith('engineering');
    });
  });

  it('updates default session mode via PUT /api/preferences/session-mode-default when pendingNewSession is true', async () => {
    storeState.pendingNewSession = true;
    storeState.currentSessionPath = null;
    hanaFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, sessionMode: 'engineering' }),
    });
    const onChange = vi.fn();

    render(<SessionModeButton mode="lightweight" onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'input.sessionModeLightweight' }));
    fireEvent.click(screen.getByText('input.sessionModeEngineering'));

    await waitFor(() => {
      expect(hanaFetchMock).toHaveBeenCalledWith(
        '/api/preferences/session-mode-default',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ sessionMode: 'engineering' }),
        }),
      );
      expect(onChange).toHaveBeenCalledWith('engineering');
    });
  });
});
