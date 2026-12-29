import { it, vi, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { useSettingsDrafts, SettingsWorkspace } from './SettingsDrafts';
import { BrowserTabSettings } from './BrowserTabSettings';
import { useToolReasoning } from './ToolReasoning';
import { api } from '../../app/api';
vi.mock('../../app/api', async (orig) => ({
  ...(await orig<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
afterEach(cleanup);
function Rows() {
  const t = useToolReasoning();
  return (
    <>
      {t.status}
      {t.nativeTools.map((n) => (
        <div key={n}>{t.control(null, n)}</div>
      ))}
    </>
  );
}
function App({ id }: { id: string }) {
  const d = useSettingsDrafts();
  return (
    <>
      {d.actions}
      <SettingsWorkspace drafts={d} id={id}>
        {({ hidden }) => (
          <div hidden={hidden}>{id === 'tab' ? <BrowserTabSettings /> : <Rows />}</div>
        )}
      </SettingsWorkspace>
    </>
  );
}
it.each(['reject', 'lost'])('%s', async (mode) => {
  let suffix = 'Dev',
    rows: Record<string, unknown> = {},
    writes: string[] = [],
    first = true;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path.endsWith('browser-tab')) {
      if (init?.method === 'PUT') {
        writes.push('tab');
        suffix = JSON.parse(String(init.body)).suffix;
      }
      return { suffix };
    }
    if (!path.endsWith('tool-reasoning')) throw Error(path);
    if (init?.method === 'POST') {
      let r = JSON.parse(String(init.body));
      writes.push(r.toolName);
      if (first && r.toolName === 'beta') {
        first = false;
        if (mode === 'lost') rows.beta = r;
        throw mode === 'lost'
          ? Error(mode)
          : Object.assign(Error(mode), { status: 400, code: 'tool_reasoning_override_invalid' });
      }
      rows[r.toolName] = r;
    }
    return {
      ok: true,
      nativeTools: ['alpha', 'beta', 'gamma'],
      efforts: ['high'],
      overrides: Object.values(rows),
    };
  });
  const v = render(<App id="tab" />);
  fireEvent.change(await screen.findByDisplayValue('Dev'), { target: { value: 'New' } });
  v.rerender(<App id="tools" />);
  for (let n of ['alpha', 'beta', 'gamma'])
    fireEvent.change(await screen.findByLabelText('Minimum effort for ' + n), {
      target: { value: 'high' },
    });
  const save = () => screen.getByText('Save changes');
  const receipt = () => document.querySelector('.settings-save-report')?.textContent;
  fireEvent.click(save());
  await screen.findByText('Save incomplete');
  expect(screen.queryByDisplayValue('New')).toBeNull();
  expect(writes).toEqual(['tab', 'alpha', 'beta']);
  expect(suffix).toBe('New');
  expect(receipt()).toContain('Acknowledged: Browser tab suffix. Acknowledged: alpha.');
  expect(receipt()).toContain(mode === 'lost' ? 'Unverified: beta.' : 'Rejected: beta.');
  expect(receipt()).toContain('Not attempted: gamma.');
  expect(receipt()?.includes('Retrying')).toBe(mode === 'lost');
  fireEvent.click(save());
  await waitFor(() =>
    expect(receipt()).toBe('Last save: Acknowledged: beta. Acknowledged: gamma.'),
  );
  expect(writes).toEqual(['tab', 'alpha', 'beta', 'beta', 'gamma']);
});
