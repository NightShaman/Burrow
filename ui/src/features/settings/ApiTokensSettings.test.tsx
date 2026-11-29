import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { ApiTokensSettings } from './ApiTokensSettings';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
afterEach(cleanup);

describe('ApiTokensSettings', () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockResolvedValue({ ok: true, supportedScopes: ['diagnostics:read'], tokens: [] });
  });

  it('loads metadata and creates a token with a one-time reveal', async () => {
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/api/settings/api-tokens'));
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'Dashboard' } });
    apiMock.mockResolvedValueOnce({
      ok: true,
      token: {
        id: 'tok-1',
        name: 'Dashboard',
        scopes: ['diagnostics:read'],
        token: 'secret-once',
        createdAt: '2026-01-01T00:00:00Z',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create API token' }));
    expect(await screen.findByDisplayValue('secret-once')).toBeTruthy();
    expect(screen.getByText(/will not be shown again/i)).toBeTruthy();
    expect(localStorage.getItem('secret-once')).toBeNull();
  });

  it('offers advertised scopes and creates a reporting-only token', async () => {
    apiMock.mockResolvedValueOnce({
      ok: true,
      supportedScopes: ['diagnostics:read', 'reporting:read'],
      tokens: [],
    });
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    expect(await screen.findByRole('option', { name: 'Reporting (read-only)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Diagnostics (read-only)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'Grafana' } });
    const create = screen.getByRole('button', { name: 'Create API token' });
    expect(create).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Scope' }), {
      target: { value: 'reporting:read' },
    });
    expect(create).toHaveProperty('disabled', false);
    apiMock.mockResolvedValueOnce({
      ok: true,
      token: { id: 'tok-2', name: 'Grafana', scopes: ['reporting:read'], token: 'fixture-token' },
    });
    fireEvent.click(create);
    expect(await screen.findByDisplayValue('fixture-token')).toBeTruthy();
    expect(apiMock).toHaveBeenLastCalledWith('/api/settings/api-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Grafana', scopes: ['reporting:read'] }),
    });
    expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveProperty('value', '');
  });

  it('does not offer reporting to an older Core', async () => {
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    expect(await screen.findByRole('option', { name: 'Diagnostics (read-only)' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Reporting (read-only)' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveProperty(
      'value',
      'diagnostics:read',
    );
  });

  it('disables creation when Core does not advertise any scopes', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, supportedScopes: [], tokens: [] });
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    expect(await screen.findByRole('option', { name: 'No scopes available' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'Dashboard' } });
    expect(screen.getByRole('button', { name: 'Create API token' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('revokes a token through the DELETE contract', async () => {
    apiMock.mockResolvedValueOnce({
      ok: true,
      supportedScopes: ['diagnostics:read'],
      tokens: [{ id: 'tok-1', name: 'Old token', scopes: ['diagnostics:read'], revokedAt: null }],
    });
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    expect(await screen.findByText('Old token')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke token' }));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith('/api/settings/api-tokens/tok-1', { method: 'DELETE' }),
    );
    await waitFor(() => expect(screen.queryByText('Old token')).toBeNull());
  });

  it('omits already-revoked tokens from the active inventory', async () => {
    apiMock.mockResolvedValueOnce({
      ok: true,
      supportedScopes: ['diagnostics:read'],
      tokens: [
        { id: 'tok-active', name: 'Active token', scopes: ['diagnostics:read'], revokedAt: null },
        {
          id: 'tok-revoked',
          name: 'Revoked token',
          scopes: ['diagnostics:read'],
          revokedAt: '2026-01-02T00:00:00Z',
        },
      ],
    });
    render(
      <ConfirmProvider>
        <ApiTokensSettings />
      </ConfirmProvider>,
    );
    expect(await screen.findByText('Active token')).toBeTruthy();
    expect(screen.queryByText('Revoked token')).toBeNull();
  });

  it('keeps creation in the primary surface and renders token inventory in the supporting column', async () => {
    apiMock.mockResolvedValueOnce({
      ok: true,
      supportedScopes: ['diagnostics:read'],
      tokens: [{ id: 'tok-1', name: 'Diagnostics', scopes: ['diagnostics:read'], revokedAt: null }],
    });
    const overflow = document.createElement('section');
    overflow.setAttribute('data-testid', 'supporting-column');
    document.body.appendChild(overflow);
    const { container } = render(
      <ConfirmProvider>
        <ApiTokensSettings overflowTarget={overflow} />
      </ConfirmProvider>,
    );
    expect(await screen.findByText('Diagnostics')).toBeTruthy();
    expect(within(container).getByLabelText('Token name')).toBeTruthy();
    expect(within(container).queryByText('Diagnostics', { exact: true })).toBeNull();
    expect(overflow.getAttribute('aria-label')).toBeNull();
    expect(overflow.querySelector('[aria-label="Existing API tokens"]')?.textContent).toContain(
      'Diagnostics',
    );
    overflow.remove();
  });
});
