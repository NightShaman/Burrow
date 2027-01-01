import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { StartupSplash } from './StartupSplash';

it('keeps the line through startup gates, rotates on slow loads and stops on unmount', () => {
  vi.useFakeTimers();
  try {
    const first = render(<StartupSplash />);
    const line = first.container.querySelector('p')!.textContent;
    first.unmount();
    const next = render(<StartupSplash status="Loading Burrow agents…" />);
    expect(next.getByRole('status').textContent).toBe('Loading Burrow agents…');
    expect(next.container.querySelector('p')!.textContent).toBe(line);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(next.container.querySelector('p')!.textContent).not.toBe(line);
    next.unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
