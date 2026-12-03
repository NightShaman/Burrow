import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { McpAppCard } from './McpAppCard';
import { loadMcpApp } from './mcpApps';
import { connectMcpApp } from './mcpAppBridge';
import { ChatTranscript } from './ChatTranscript';
import { ToolActivityCard } from './ChatMessage';
import type { Agent } from '../../app/types';
vi.mock('./mcpApps', async (original) => ({
  ...(await original<typeof import('./mcpApps')>()),
  loadMcpApp: vi.fn(),
  callMcpApp: vi.fn(),
}));
vi.mock('./mcpAppBridge', async (original) => ({
  ...(await original<typeof import('./mcpAppBridge')>()),
  connectMcpApp: vi.fn(),
}));
const app = {
  appId: 'weather-1',
  title: 'Chicago weather',
  provider: 'Weather provider',
  resourceUri: 'ui://weather',
};
const resource = {
  sandboxUrl: 'http://sandbox.localhost:4201/_burrow/mcp-app-sandbox/' + 'a'.repeat(43),
  bootstrapId: 'b'.repeat(43),
  html: '<h1>Untrusted HTML must not be in the host DOM</h1>',
  tool: { name: 'weather' },
  input: {},
  result: { content: [] },
};
const close = vi.fn();
const dispose = vi.fn();
beforeEach(() => {
  vi.mocked(loadMcpApp).mockReset().mockResolvedValue(resource);
  close.mockReset().mockResolvedValue(undefined);
  dispose.mockReset();
  vi.mocked(connectMcpApp)
    .mockReset()
    .mockImplementation((options) => {
      options.onReady();
      return { close, dispose, updateContext: vi.fn() };
    });
});
afterEach(cleanup);
it('renders an inline App with visible provenance, never server HTML in the host DOM', async () => {
  const { container } = render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  expect(screen.getByText('MCP · Weather provider')).toBeTruthy();
  expect(screen.queryByText('Untrusted HTML must not be in the host DOM')).toBeNull();
  const frame = container.querySelector('iframe')!;
  expect(frame.title).toBe('Chicago weather App');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
  expect(frame.hasAttribute('credentialless')).toBe(true);
  expect(frame.getAttribute('allow')).toContain("camera 'none'");
  expect(frame.hasAttribute('srcdoc')).toBe(false);
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
});
it('unmounts and tears down a hidden App, then refetches once without stale-frame mounting', async () => {
  const { container } = render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Hide app' }));
  await waitFor(() => expect(container.querySelector('iframe')).toBeNull());
  expect(close).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Open app' }));
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledTimes(2));
  expect(loadMcpApp).toHaveBeenCalledTimes(2);
});
it('shows a compact isolated error and retry without hiding ordinary output', async () => {
  vi.mocked(loadMcpApp).mockRejectedValueOnce(new Error('Connection disabled.'));
  render(
    <>
      <p>Text fallback stays available.</p>
      <McpAppCard app={app} />
    </>,
  );
  expect(await screen.findByText('App unavailable. Connection disabled.')).toBeTruthy();
  expect(screen.getByText('Text fallback stays available.')).toBeTruthy();
  expect(connectMcpApp).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
});
it('aborts a pending resource fetch when leaving the transcript and ignores late resolution', async () => {
  let resolve!: (value: typeof resource) => void;
  vi.mocked(loadMcpApp).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = render(<McpAppCard app={app} />);
  const signal = vi.mocked(loadMcpApp).mock.calls[0][1];
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(resource));
  expect(connectMcpApp).not.toHaveBeenCalled();
});
it('does not reinitialize an App when polling reconstructs the descriptor', async () => {
  const view = render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  view.rerender(<McpAppCard app={{ ...app }} />);
  expect(connectMcpApp).toHaveBeenCalledOnce();
  expect(loadMcpApp).toHaveBeenCalledOnce();
});
it('requires an explicit link action in the host and opens links in a separate tab', async () => {
  render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  let approved!: Promise<void>;
  act(() => {
    approved = vi.mocked(connectMcpApp).mock.calls[0][0].openLink('https://example.com/details');
  });
  const link = screen.getByRole('link', { name: 'Open example.com' });
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  fireEvent.click(link);
  await expect(approved).resolves.toBeUndefined();
  expect(screen.queryByRole('link')).toBeNull();
});
it('renders Apps outside collapsed activity receipts and deduplicates one app reference', async () => {
  const { container } = render(
    <ToolActivityCard
      activity={{
        items: [
          { id: '1', label: 'Weather', status: 'ok', mcpApp: app },
          { id: '2', label: 'Weather again', status: 'ok', mcpApp: app },
        ],
      }}
    />,
  );
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  const card = screen.getByRole('region', { name: 'Chicago weather interactive App' });
  expect(card.closest('details')).toBeNull();
  expect(container.querySelector('details')?.open).toBe(false);
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
});
it('leaves ordinary tools unchanged and does not infer Apps from tool output', () => {
  const { container } = render(
    <ToolActivityCard
      activity={{
        items: [
          {
            id: '1',
            label: 'Normal tool',
            status: 'ok',
            detail: 'ui://not-an-app <script>bad()</script>',
          },
        ],
      }}
    />,
  );
  expect(screen.getByText('Normal tool')).toBeTruthy();
  expect(container.querySelectorAll('iframe')).toHaveLength(0);
  expect(loadMcpApp).not.toHaveBeenCalled();
});
it('renders an App-only persisted assistant turn without requiring an answer bubble', async () => {
  const parent: Agent = {
    id: 'hatchet',
    name: 'Hatchet',
    avatar: 'H',
    activity: '',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 1,
    workspace: '',
    files: [],
    subagents: [],
  };
  const { container } = render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Operator', avatar: 'O' }}
      isNewSession={false}
      turns={[
        {
          type: 'message',
          role: 'assistant',
          content: '',
          runId: 'run-app',
          metadata: { toolActivity: { items: [{ id: '1', label: 'Weather', mcpApp: app }] } },
        },
      ]}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  expect(container.querySelector('.final-answer')).toBeNull();
});

it('isolates an invalid document route without suggesting operator sandbox setup', async () => {
  vi.mocked(loadMcpApp).mockRejectedValueOnce(
    new Error('The App document address is not supported.'),
  );
  render(<McpAppCard app={app} />);
  expect(
    await screen.findByText('App unavailable. The App document address is not supported.'),
  ).toBeTruthy();
  expect(connectMcpApp).not.toHaveBeenCalled();
});

it('keeps the iframe connected until controlled Hide receives teardown completion', async () => {
  let finish!: () => void;
  close.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const { container } = render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Hide app' }));
  expect(container.querySelector('iframe')?.isConnected).toBe(true);
  expect(screen.getByRole('button', { name: 'Closing…' }).hasAttribute('disabled')).toBe(true);
  await act(async () => finish());
  expect(container.querySelector('iframe')).toBeNull();
  expect(screen.getByRole('button', { name: 'Open app' })).toBeTruthy();
});
it('tears down a mounted App on saved disable and reloads with a fresh capability on re-enable', async () => {
  const { container } = render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  const change = (enabled: boolean) =>
    window.dispatchEvent(
      new CustomEvent('burrow:mcp-apps-settings-changed', {
        detail: {
          ok: true,
          settings: { enabled, sandboxPort: null, sandboxPublicOrigin: null },
          effective: {
            status: enabled ? 'listening' : 'disabled',
            sandboxPort: 4201,
            sandboxOrigin: enabled ? 'http://sandbox.localhost:4201' : null,
            error: null,
          },
        },
      }),
    );
  act(() => {
    change(false);
  });
  expect(close).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(container.querySelector('iframe')).toBeNull();
  expect(screen.getByText('MCP Apps are disabled.')).toBeTruthy();
  expect(loadMcpApp).toHaveBeenCalledOnce();
  act(() => {
    change(true);
  });
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledTimes(2));
  expect(loadMcpApp).toHaveBeenCalledTimes(2);
});
it('aborts a stale fetch on listener failure and does not mount its late result', async () => {
  let resolve!: (value: typeof resource) => void;
  vi.mocked(loadMcpApp).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const { container } = render(<McpAppCard app={app} />);
  const signal = vi.mocked(loadMcpApp).mock.calls[0][1];
  act(() => {
    window.dispatchEvent(
      new CustomEvent('burrow:mcp-apps-settings-changed', {
        detail: {
          settings: { enabled: true },
          effective: { status: 'error', error: 'Sandbox port is in use.' },
        },
      }),
    );
    expect(signal.aborted).toBe(true);
  });
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(resource));
  expect(container.querySelector('iframe')).toBeNull();
  expect(connectMcpApp).not.toHaveBeenCalled();
  expect(screen.getByText('Sandbox port is in use.')).toBeTruthy();
});

it('allows explicit retry after an unavailable-listener event without another settings write', async () => {
  render(<McpAppCard app={app} />);
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledOnce());
  act(() => {
    window.dispatchEvent(
      new CustomEvent('burrow:mcp-apps-settings-changed', {
        detail: {
          settings: { enabled: true },
          effective: { status: 'error', error: 'Sandbox port is in use.' },
        },
      }),
    );
  });
  expect(screen.getByText('Sandbox port is in use.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(connectMcpApp).toHaveBeenCalledTimes(2));
  expect(loadMcpApp).toHaveBeenCalledTimes(2);
});
