import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PersistentRunDuration } from './PersistentHoursInput';

afterEach(cleanup);

it('keeps typed duration local until Enter or leaving the control', () => {
  const onSave = vi.fn();
  render(<PersistentRunDuration hours={4} disabled={false} onSave={onSave} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Run duration' });
  expect(field.value).toBe('4');
  fireEvent.change(field, { target: { value: '12' } });
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onSave).toHaveBeenLastCalledWith(12);
  fireEvent.change(field, { target: { value: '24' } });
  fireEvent.blur(field);
  expect(onSave).toHaveBeenLastCalledWith(24);
  fireEvent.change(field, { target: { value: '25' } });
  fireEvent.blur(field);
  expect(field.value).toBe('4');
  expect(onSave.mock.calls).toEqual([[12], [24]]);
});

it('steps from the edited value without saving the intermediate draft', () => {
  const onSave = vi.fn();
  render(<PersistentRunDuration hours={4} disabled={false} onSave={onSave} />);
  const field = screen.getByRole('textbox', { name: 'Run duration' });
  const increment = screen.getByRole('button', { name: /Increase run duration/ });
  fireEvent.change(field, { target: { value: '12' } });
  fireEvent.blur(field, { relatedTarget: increment });
  fireEvent.click(increment);
  expect(onSave.mock.calls).toEqual([[13]]);
});
