import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  usePersistedAgentSelection,
  usePersistedLayout,
  usePersistedTheme,
} from './usePersistedLayout';

beforeEach(() => localStorage.clear());

describe('persisted layout state', () => {
  it('loads legacy values and rewrites them as validated versioned payloads', async () => {
    localStorage.setItem('hc.theme', 'midnight');
    localStorage.setItem('hc.selectedAgentId', 'node-1::smatchet');
    const theme = renderHook(() => usePersistedTheme());
    const agent = renderHook(() => usePersistedAgentSelection());

    expect(theme.result.current[0]).toBe('midnight');
    expect(agent.result.current[0]).toBe('node-1::smatchet');
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('hc.theme') ?? '{}')).toEqual({
        version: 1,
        value: 'midnight',
      }),
    );
    expect(JSON.parse(localStorage.getItem('hc.selectedAgentId') ?? '{}')).toEqual({
      version: 1,
      value: 'node-1::smatchet',
    });
  });

  it.each(['midnight', 'halloween', 'violet-grove'] as const)(
    'roundtrips %s independently through reload',
    (selected) => {
      const theme = renderHook(() => usePersistedTheme());
      act(() => theme.result.current[1](selected));
      expect(JSON.parse(localStorage.getItem('hc.theme') ?? '{}')).toEqual({
        version: 1,
        value: selected,
      });
      theme.unmount();
      const reloaded = renderHook(() => usePersistedTheme());
      expect(reloaded.result.current[0]).toBe(selected);
      reloaded.unmount();
    },
  );

  it('rejects invalid themes', () => {
    localStorage.setItem('hc.theme', JSON.stringify({ version: 1, value: 'ultraviolet-chaos' }));
    expect(renderHook(() => usePersistedTheme()).result.current[0]).toBe('smatchet');
  });

  it('validates legacy layout bounds and panel IDs', () => {
    localStorage.setItem('hc.rightPanelDefaultsVersion', '3');
    localStorage.setItem('hc.leftSplit', '99');
    localStorage.setItem('hc.rightSplit', '65');
    localStorage.setItem('hc.leftTopPanel', 'cursed-panel');
    const { result } = renderHook(() => usePersistedLayout());

    expect(result.current.leftSplit).toBe(40);
    expect(result.current.rightSplit).toBe(65);
    expect(result.current.leftTopPanel).toBe('agents');
  });

  it('defaults rail layouts to divided and persists a full-rail choice without touching panel selections', async () => {
    localStorage.setItem('hc.rightPanelDefaultsVersion', '3');
    const { result } = renderHook(() => usePersistedLayout());

    expect(result.current.leftRailLayout).toBe('divided');
    expect(result.current.rightRailLayout).toBe('divided');
    expect(result.current.leftTopPanel).toBe('agents');
    expect(result.current.leftBottomPanel).toBe('none');

    act(() => result.current.setLeftRailLayout('bottom'));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('hc.leftRailLayout') ?? '{}')).toEqual({
        version: 1,
        value: 'bottom',
      }),
    );
    expect(result.current.leftTopPanel).toBe('agents');
    expect(result.current.leftBottomPanel).toBe('none');
  });
});

it('keeps single selection separate from remembered divided selections and split across reload', () => {
  const hook = renderHook(() => usePersistedLayout());
  act(() => {
    hook.result.current.setLeftSplit(45);
    hook.result.current.setLeftRailLayout('single');
    hook.result.current.setLeftSinglePanel('system');
  });
  hook.unmount();
  const { result } = renderHook(() => usePersistedLayout());
  expect(result.current.leftSinglePanel).toBe('system');
  act(() => result.current.setLeftRailLayout('divided'));
  expect(result.current.leftTopPanel).toBe('agents');
  expect(result.current.leftBottomPanel).toBe('none');
  expect(result.current.leftSplit).toBe(45);
});

it.each([61, 70, 75])('roundtrips archived left-rail trigger %s through reload', (split) => {
  const hook = renderHook(() => usePersistedLayout());
  act(() => hook.result.current.setLeftSplit(split));
  hook.unmount();
  const reload = renderHook(() => usePersistedLayout());
  expect(reload.result.current.leftSplit).toBe(split);
  reload.unmount();
});
it.each([24, 76, 99])('rejects out-of-range persisted split %s on both rails', (split) => {
  localStorage.setItem('hc.leftSplit', JSON.stringify({ version: 1, value: split }));
  localStorage.setItem('hc.rightSplit', JSON.stringify({ version: 1, value: split }));
  const hook = renderHook(() => usePersistedLayout());
  expect(hook.result.current.leftSplit).toBe(40);
  expect(hook.result.current.rightSplit).toBe(50);
  hook.unmount();
});

it.each(['workspace', JSON.stringify({ version: 1, value: 'workspace' }), 'codex'])(
  'falls back for removed panel ID payload %s without losing native Accounts',
  (payload) => {
    localStorage.setItem('hc.rightPanelDefaultsVersion', '3');
    for (const slot of [
      'leftTopPanel',
      'leftBottomPanel',
      'leftSinglePanel',
      'rightTopPanel',
      'rightBottomPanel',
      'rightSinglePanel',
    ]) {
      localStorage.setItem(`hc.${slot}`, payload);
    }
    localStorage.setItem('hc.leftRailLayout', 'bottom');
    localStorage.setItem('hc.rightRailLayout', 'single');
    localStorage.setItem('hc.leftSplit', '67');
    localStorage.setItem('hc.rightCollapsed', 'true');
    localStorage.setItem('hc.chatSettingsSide', 'left');
    const hook = renderHook(() => usePersistedLayout());
    expect(hook.result.current).toMatchObject({
      leftRailLayout: 'bottom',
      rightRailLayout: 'single',
      leftSplit: 67,
      rightCollapsed: true,
      chatSettingsSide: 'left',
    });
    expect(hook.result.current.leftTopPanel).toBe('agents');
    expect(hook.result.current.leftBottomPanel).toBe('none');
    expect(hook.result.current.leftSinglePanel).toBe('none');
    expect(hook.result.current.rightTopPanel).toBe('none');
    expect(hook.result.current.rightBottomPanel).toBe('none');
    expect(hook.result.current.rightSinglePanel).toBe('none');
    act(() => hook.result.current.setRightTopPanel('accounts'));
    hook.unmount();
    const reload = renderHook(() => usePersistedLayout());
    expect(reload.result.current.rightTopPanel).toBe('accounts');
    reload.unmount();
  },
);

it.each(['paper', 'high-contrast'])('falls back when the removed %s theme was saved', (removed) => {
  localStorage.setItem('hc.theme', JSON.stringify({ version: 1, value: removed }));
  const theme = renderHook(() => usePersistedTheme());
  expect(theme.result.current[0]).toBe('smatchet');
});

it('retains operator panel choices when adopting a new defaults version', () => {
  localStorage.setItem('hc.rightPanelDefaultsVersion', '2');
  localStorage.setItem('hc.leftTopPanel', 'system');
  localStorage.setItem('hc.rightTopPanel', 'agents');
  const { result } = renderHook(() => usePersistedLayout());
  expect(result.current.leftTopPanel).toBe('system');
  expect(result.current.rightTopPanel).toBe('agents');
  expect(localStorage.getItem('hc.rightPanelDefaultsVersion')).toBe('3');
});
