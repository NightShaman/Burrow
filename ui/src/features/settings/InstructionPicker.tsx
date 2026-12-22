import { useEffect, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { modContributionsChangedEvent } from '../../app/apiTargets';
import {
  cutoffs,
  readLayers,
  recipients,
  revisions,
  type Layer,
  type InstructionSnapshot,
} from './instructionLayers';
import './instructionPicker.css';

type Props = {
  modId: string;
  settingsUrl: string;
  signal: AbortSignal;
  finish: (snapshot: InstructionSnapshot | null) => void;
};
export function InstructionPicker({ modId, settingsUrl, signal, finish }: Props) {
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [id, setId] = useState('');
  const [cut, setCut] = useState('');
  const [history, setHistory] = useState<Awaited<ReturnType<typeof revisions>>>([]);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [review, setReview] = useState<InstructionSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const lock = useRef(false);
  const top = useRef<HTMLDivElement>(null);
  const cancel = () => finish(null);
  useEffect(() => {
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, signal]);
    window.addEventListener(modContributionsChangedEvent, cancel, { signal: active });
    window.addEventListener('burrow:auth-required', cancel, { signal: active });
    window.addEventListener('pagehide', cancel, { signal: active });
    void recipients(modId, settingsUrl, active)
      .then((list) => {
        if (!active.aborted) {
          setAgents(list);
          setBusy(false);
        }
      })
      .catch(() => {
        if (!active.aborted) setError('Recipient or agents unavailable. Reopen Settings.');
      });
    return () => controller.abort();
  }, [modId, settingsUrl, signal]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, signal]);
    void (async () => {
      const rows = await revisions(id, active);
      const next = await readLayers(id, cut, rows, active);
      if (!active.aborted) {
        setHistory(rows);
        setLayers(next);
        setBusy(false);
      }
    })().catch(() => {
      if (!active.aborted) {
        setBusy(false);
        setError('Could not verify these instructions. Choose another revision or reopen.');
      }
    });
    return () => controller.abort();
  }, [id, cut, signal]);
  function change(agent: string, rev: string) {
    setError('');
    setBusy(!!agent);
    setId(agent);
    setCut(rev);
    setSelected(new Set());
    setLayers([]);
    if (agent !== id) setHistory([]);
  }
  async function approve() {
    if (!review || signal.aborted || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const rows = await revisions(id, signal);
      const fresh = await readLayers(id, cut, rows, signal);
      const registry = await recipients(modId, settingsUrl, signal);
      if (
        !signal.aborted &&
        registry.some((a) => a.id === id) &&
        JSON.stringify(layers) === JSON.stringify(fresh)
      ) {
        finish(review);
        return;
      }
    } catch {
      /* Never return API error bodies or a stale selection to the caller. */
    }
    if (!signal.aborted)
      setError('The source or recipient changed or could not be verified. Cancel and start again.');
  }
  useEffect(() => {
    if (review) top.current?.focus();
  }, [review]);
  return (
    <AccessibleModal
      role="dialog"
      aria-labelledby="instruction-title"
      className="confirm-dialog instruction-picker"
      onClose={cancel}
    >
      <header>
        <h2 id="instruction-title">{review ? 'Review instructions' : 'Select instructions'}</h2>
        <p>
          Recipient: <strong>{modId}</strong> · {settingsUrl.split('?v=')[1] || 'unversioned'}
        </p>
      </header>
      <div className="instruction-body" ref={top} tabIndex={-1}>
        {review ? (
          <>
            <p>
              Agent: {id} · {review.capturedAt}
            </p>
            <p>
              Only the layers below will be shared. Check for private text and credentials before
              sharing.
            </p>
            {cut && (
              <p>
                Historical selection · Assignment history may be incomplete. No historical skill
                bodies are included.
              </p>
            )}
            {review.layers.map((l, i) => (
              <section key={i}>
                <strong>
                  {l.kind} · {l.scope}
                </strong>
                <p>{l.revision || 'Revision unavailable'}</p>
                <pre>{l.missing ?? l.text}</pre>
              </section>
            ))}
          </>
        ) : (
          <>
            <label>
              Agent
              <select value={id} onChange={(e) => change(e.target.value, '')}>
                <option value="">Choose an agent</option>
                {agents.map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.name} · {a.id}
                  </option>
                ))}
              </select>
            </label>
            {id && (
              <label>
                Revision
                <select value={cut} onChange={(e) => change(id, e.target.value)}>
                  <option value="">Current</option>
                  {cutoffs(history).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.actor?.type === 'system' && r.actor.id === 'baseline'
                        ? 'Initial baseline'
                        : 'Through'}{' '}
                      {r.id} · {r.agentId === null ? 'Global ' : ''}
                      {r.kind} {r.key} · {new Date(r.at).toLocaleString()}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {cut && (
              <p>
                Reconstructed by revision order, not a run replay. Assignment history may be
                incomplete. Historical skill bodies are unavailable.
              </p>
            )}
            {busy && !error && <p role="status">Loading…</p>}
            {layers.map((l, i) => (
              <label key={i} className="instruction-row">
                <input
                  type="checkbox"
                  checked={selected.has(i)}
                  onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(i);
                    else next.delete(i);
                    setSelected(next);
                  }}
                />
                <span>
                  {l.kind} · {l.scope}
                  <small>
                    {l.revision || 'Revision unavailable'} ·{' '}
                    {l.missing ?? `${l.text?.length} characters`}
                  </small>
                </span>
              </label>
            ))}
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer className="confirm-dialog-actions">
        <button type="button" onClick={cancel}>
          Cancel
        </button>
        {review ? (
          <>
            <button type="button" disabled={busy} onClick={() => setReview(null)}>
              Back
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={(e) => {
                if (e.isTrusted) void approve();
              }}
            >
              Share once
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={busy || !selected.size}
            onClick={() =>
              setReview({
                format: 'burrow-instructions-v1',
                agentId: id,
                capturedAt: new Date().toISOString(),
                layers: layers.filter((_, i) => selected.has(i)),
              })
            }
          >
            Review selection
          </button>
        )}
      </footer>
    </AccessibleModal>
  );
}
