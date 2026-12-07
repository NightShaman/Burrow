import { beforeEach, describe, expect, it } from 'vitest';
import { setupOperation } from './setupOperation';

const form = {
  operatorName: ' Operator ',
  operatorAvatar: 'a',
  name: ' Agent One ',
  avatar: 'b',
  soul: 'original',
  connectionId: 'c',
  model: 'm',
};
beforeEach(() => localStorage.clear());
describe('setupOperation retained submission', () => {
  it('reuses the exact serialized payload and operation ID when the form changes', () => {
    const first = setupOperation(form);
    const retry = setupOperation({ ...form, name: 'Different', soul: 'changed', model: 'other' });
    expect(first.operationId).toBeTruthy();
    expect(first.documents.map(({ kind }) => kind)).toEqual([
      'SOUL',
      'RULES',
      'ORIENTATION',
      'AGENT_RULES',
      'TOOLS',
    ]);
    expect(retry.operationId).toBe(first.operationId);
    expect(JSON.stringify(retry)).toBe(JSON.stringify(first));
    expect(localStorage.getItem('hc.setupOperation')).toBe(JSON.stringify(first));
  });
  it('repairs only the legacy five-document payload while retaining its ID and content', () => {
    const first = setupOperation(form);
    const retired = { kind: 'DREAM_MEMORY', markdown: 'Retained legacy content' };
    const legacy = {
      ...first,
      documents: [...first.documents.filter((d) => d.kind !== 'AGENT_RULES'), retired],
    };
    localStorage.setItem('hc.setupOperation', JSON.stringify(legacy));
    const repaired = setupOperation({ ...form, soul: 'changed' });
    expect(repaired.operationId).toBe(first.operationId);
    expect(repaired.documents).toEqual([...first.documents, retired]);
    expect(localStorage.getItem('hc.setupOperation')).toBe(JSON.stringify(repaired));
    expect(JSON.stringify(setupOperation({ ...form, name: 'other' }))).toBe(
      JSON.stringify(repaired),
    );
  });
  it('replays a complete old six-kind submission unchanged, even with new form edits', () => {
    const original = {
      ...setupOperation(form),
      documents: [
        ...setupOperation(form).documents.map((document) =>
          document.kind === 'AGENT_RULES' ? { ...document, kind: 'PREFERENCES' } : document,
        ),
        { kind: 'DREAM_MEMORY', markdown: 'Original retired content' },
      ],
    };
    const bytes = JSON.stringify(original);
    localStorage.setItem('hc.setupOperation', bytes);
    expect(JSON.stringify(setupOperation({ ...form, name: 'Different', soul: 'changed' }))).toBe(
      bytes,
    );
    expect(localStorage.getItem('hc.setupOperation')).toBe(bytes);
  });
  it('replays a complete legacy PREFERENCES submission without rewriting its content or ID', () => {
    const current = setupOperation(form);
    const documents = current.documents.map((document) =>
      document.kind === 'AGENT_RULES'
        ? { kind: 'PREFERENCES', markdown: 'Legacy preferences content' }
        : document,
    );
    const bytes = JSON.stringify({ ...current, documents });
    localStorage.setItem('hc.setupOperation', bytes);
    expect(JSON.stringify(setupOperation({ ...form, name: 'Changed' }))).toBe(bytes);
    expect(localStorage.getItem('hc.setupOperation')).toBe(bytes);
  });
  it('does not rewrite other incomplete retained submissions or duplicate kinds', () => {
    const first = setupOperation(form);
    for (const documents of [
      first.documents.filter(({ kind }) => kind !== 'AGENT_RULES'),
      [
        ...first.documents.filter(({ kind }) => kind !== 'AGENT_RULES'),
        { kind: 'DREAM_MEMORY', markdown: null },
      ],
      [...first.documents.filter(({ kind }) => kind !== 'AGENT_RULES'), first.documents[0]],
    ]) {
      const bytes = JSON.stringify({ ...first, documents });
      localStorage.setItem('hc.setupOperation', bytes);
      expect(JSON.stringify(setupOperation(form))).toBe(bytes);
      expect(localStorage.getItem('hc.setupOperation')).toBe(bytes);
    }
  });
});
