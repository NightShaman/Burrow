import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  UnsavedChangesProvider,
  useUnsavedChanges,
  type Registration,
  type ReportWrite,
} from '../../app/UnsavedChanges';

const Shared = createContext(false);
export const useSharedSettingsActions = () => useContext(Shared);

type RenderEditor = (targets: {
  overflowColumn: HTMLElement | null;
  setOverflowColumn: (element: HTMLElement | null) => void;
  hidden: boolean;
}) => ReactNode;

type Observe = (id: string, slots: ReadonlySet<Registration> | null) => void;

// Keep the actual editor (including File objects, portals and imperative mounts)
// while it owns work. Clean editors still unmount and refresh on the next visit.
function Editor({
  id,
  render,
  observe,
  hidden,
}: {
  id: string;
  render: RenderEditor;
  observe: Observe;
  hidden: boolean;
}) {
  const [overflowColumn, setOverflowColumn] = useState<HTMLElement | null>(null);
  const publish = useCallback(
    (slots: ReadonlySet<Registration>) => observe(id, slots),
    [id, observe],
  );
  useLayoutEffect(() => () => observe(id, null), [id, observe]);
  return (
    <Shared.Provider value>
      <UnsavedChangesProvider observe={publish}>
        {render({ overflowColumn, setOverflowColumn, hidden })}
      </UnsavedChangesProvider>
    </Shared.Provider>
  );
}

export function useSettingsDrafts() {
  const scopes = useRef(new Map<string, ReadonlySet<Registration>>());
  const [, setStatus] = useState('');
  const previous = useRef('');
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  // React batches updates after awaited HTTP calls. Wait for the commit before
  // reading live validation/dirty flags or advancing the leave guard.
  const [checkpoint, setCheckpoint] = useState<{ resolve: () => void }>();
  useLayoutEffect(() => checkpoint?.resolve(), [checkpoint]);
  const [receipt, setReceipt] = useState('');
  const [failed, setFailed] = useState(false);
  const observe = useCallback<Observe>((id, slots) => {
    if (slots && [...slots].some(({ current }) => current.dirty || current.busy))
      scopes.current.set(id, slots);
    else scopes.current.delete(id);
    const snapshot = [...scopes.current].map(([key, group]) => [
      key,
      [...group].some((r) => r.current.dirty),
      [...group].some((r) => r.current.dirty && !r.current.operation),
      [...group].some((r) => r.current.busy),
      [...group].map((r) => r.current.saveFeedback).filter(Boolean),
    ]);
    const next = JSON.stringify(snapshot);
    if (next !== previous.current) {
      previous.current = next;
      setStatus(next);
      if (!snapshot.length) setFailed(false);
    }
  }, []);
  const entries = () => [...scopes.current.values()].flatMap((group) => [...group]);
  const dirty = entries().some((r) => r.current.dirty);
  const hasChanges = entries().some((r) => r.current.dirty && !r.current.operation);
  const busy = saving || entries().some((r) => r.current.busy);
  const save = async () => {
    if (lock.current || busy) return false;
    lock.current = true;
    setSaving(true);
    setFailed(false);
    setReceipt('');
    const writes: string[] = [];
    let uncertain = false;
    const record: ReportWrite = (label, outcome) => {
      writes.push(`${outcome}: ${label}.`);
      if (outcome === 'Unverified') uncertain = true;
    };
    let ok = true;
    try {
      // Serial saves let dependent forms see earlier acknowledgements. A failed
      // form keeps its own error and draft; independent forms still get a turn.
      for (const slot of entries().filter((r) => r.current.dirty && !r.current.operation)) {
        if (!entries().includes(slot) || !slot.current.dirty) continue;
        try {
          const editor = slot.current;
          if (
            editor.busy ||
            !(await (editor.saveWithReport ? editor.saveWithReport(record) : editor.save()))
          )
            ok = false;
        } catch {
          ok = false;
        }
        await new Promise<void>((resolve) => setCheckpoint({ resolve }));
      }
      if (entries().some((r) => !r.current.operation && (r.current.dirty || r.current.busy)))
        ok = false;
      if (uncertain) writes.push('Retrying may repeat an unverified write.');
      if (writes.length) setReceipt(`Last save: ${writes.join(' ')}`);
      setFailed(!ok);
      return ok && !entries().some((r) => r.current.dirty);
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };
  const discard = () => {
    if (lock.current || busy) return;
    setFailed(false);
    setReceipt('');
    for (const slot of entries()) if (slot.current.dirty) slot.current.discard();
  };
  useUnsavedChanges({ dirty, busy, save, discard });
  const reportId = useId();
  const outstanding = entries().filter((r) => r.current.dirty && !r.current.operation);
  const feedback = failed
    ? outstanding
        .map((r) => r.current.saveFeedback)
        .filter(Boolean)
        .join(' ')
    : '';
  const issues =
    feedback && outstanding.some((r) => !r.current.saveFeedback)
      ? `${feedback} Other settings also remain unsaved.`
      : feedback;
  const report = [
    receipt,
    issues,
    receipt && failed && !issues ? 'Some changes remain unsaved.' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const actions = (
    <div className="settings-draft-actions">
      <div className="sr-only" role="status">
        {report}
      </div>
      {report ? (
        <>
          <span>
            {hasChanges
              ? failed && !issues
                ? 'Save incomplete'
                : 'Unsaved changes'
              : dirty
                ? 'Pending action'
                : 'Saved'}
          </span>
          <button
            type="button"
            className="secondary"
            popoverTarget={reportId}
            aria-label={issues ? 'Review save issues' : 'Review last save'}
          >
            Review
          </button>
          <div id={reportId} popover="auto" className="settings-save-report">
            {report}
          </div>
        </>
      ) : (
        <span
          role="status"
          title={failed ? 'Some changes could not be saved. Review and retry.' : undefined}
        >
          {dirty
            ? failed
              ? 'Save failed'
              : hasChanges
                ? 'Unsaved changes'
                : 'Pending action'
            : ''}
        </span>
      )}
      <button type="button" className="secondary" disabled={!dirty || busy} onClick={discard}>
        Discard
      </button>
      <button
        type="button"
        className="primary"
        disabled={!hasChanges || busy}
        onClick={() => void save()}
      >
        {saving ? 'Saving…' : 'Save changes'}
      </button>
    </div>
  );
  return { actions, saving, scopes, observe };
}
export function SettingsWorkspace({
  id,
  drafts,
  children,
}: {
  id: string;
  drafts: ReturnType<typeof useSettingsDrafts>;
  children: RenderEditor;
}) {
  const editors = useRef(new Map<string, RenderEditor>());
  const visible = new Map([[id, children]]);
  for (const [key, editor] of editors.current)
    if (key !== id && (drafts.saving || drafts.scopes.current.has(key))) visible.set(key, editor);
  useLayoutEffect(() => {
    editors.current = visible;
  });
  return [...visible].map(([key, editor]) => (
    <Editor key={key} id={key} render={editor} observe={drafts.observe} hidden={key !== id} />
  ));
}

/** Nested selectors can retain a keyed form rather than resetting it on selection. */
export function SettingsEditors({ selected, children }: { selected: string; children: ReactNode }) {
  const drafts = useSettingsDrafts();
  return (
    <SettingsWorkspace drafts={drafts} id={selected}>
      {({ hidden }) => <div hidden={hidden}>{children}</div>}
    </SettingsWorkspace>
  );
}
