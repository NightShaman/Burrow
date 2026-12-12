import { useEffect, useRef, useState } from 'react';
import { api, jsonMutation, type PersistentRun } from '../../app/api';

import { parsePersistentHours, PersistentHoursInput } from './PersistentHoursInput';
import { isPersistentRun, type PersistentActivity } from './persistentRun';

export function PersistentRunActivity({ run }: { run: PersistentActivity }) {
  // A response to Extend must never update a newly selected or restarted run.
  return (
    <PersistentRunControls
      key={JSON.stringify([run.agentId, run.sessionId, run.runId, run.persistent.startedAt])}
      run={run}
    />
  );
}

function PersistentRunControls({ run }: { run: PersistentActivity }) {
  const [value, setValue] = useState('1');
  const hours = parsePersistentHours(value);
  const [now, setNow] = useState(Date.now);
  const [ack, setAck] = useState<PersistentRun>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  // Older polls may resolve after Extend. Deadlines only increase for a run.
  const deadline = Math.max(
    Date.parse(run.persistent.deadline),
    ack ? Date.parse(ack.deadline) : 0,
  );
  const remaining = Math.max(0, deadline - now);
  const minutes = Math.floor(remaining / 60_000);
  const label = !remaining
    ? 'Deadline reached'
    : minutes < 1
      ? 'Less than 1m left'
      : `${minutes >= 60 ? `${Math.floor(minutes / 60)}h ` : ''}${minutes % 60}m left`;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  async function extend() {
    if (inFlight.current || run.cancelling || Date.now() >= deadline || hours === null) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const { persistent } = await api<{ persistent?: unknown }>(
        `/api/chat/${encodeURIComponent(run.runId)}/extend`,
        jsonMutation('POST', { agentId: run.agentId, sessionId: run.sessionId, hours }),
      );
      if (
        !isPersistentRun(persistent) ||
        persistent.startedAt !== run.persistent.startedAt ||
        Date.parse(persistent.deadline) <= deadline
      ) {
        throw new Error('Core did not acknowledge a new deadline.');
      }
      setAck(persistent);
      setNow(Date.now());
    } catch (reason) {
      setError(
        `Could not extend run: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <div className="persistent-run-activity" role="group" aria-label="Persistent Mode activity">
      <div>
        <strong>Persistent Mode</strong> <span role="timer">{label}</span>
      </div>
      {!run.cancelling && Boolean(remaining) && (
        <div className="persistent-run-extension">
          <PersistentHoursInput
            label="Extension duration"
            value={value}
            disabled={pending}
            onChange={setValue}
            onStep={(next) => setValue(String(next))}
          />
          <button
            className="secondary"
            type="button"
            disabled={pending || hours === null}
            onClick={() => void extend()}
          >
            {pending ? 'Extending…' : 'Extend'}
          </button>
        </div>
      )}
      {error && (
        <div className="persistent-run-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
