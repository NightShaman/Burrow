import { useState } from 'react';
import { api } from '../../app/api';
import { BackgroundMinionList } from './BackgroundMinionList';
import { formatTime, ToolActivityCard } from './ChatMessage';
import type { BackgroundMinion, BackgroundRuntimeActivity } from './chatActivityProjection';

type CancelState = {
  runId: string;
  status: 'pending' | 'cancelled' | 'claimed' | 'error';
};

export function BackgroundActivityCard({
  row,
  onOpenMinion,
}: {
  row: BackgroundRuntimeActivity;
  onOpenMinion?: (child: BackgroundMinion) => void;
}) {
  const { activity, waiting, recovery, cancelTarget, sourceLabel, minions } = row;
  const [cancel, setCancel] = useState<CancelState>();
  const stageId = row.stageId ?? cancelTarget?.runId;
  const status = cancel?.runId === stageId ? cancel?.status : undefined;
  const warning = Boolean(recovery?.diagnostic || recovery?.unresolvedSince);
  const cancelWait = async () => {
    if (!cancelTarget || status === 'pending' || status === 'claimed') return;
    const { runId, agentId } = cancelTarget;
    const attempt: CancelState = { runId, status: 'pending' };
    setCancel(attempt);
    let result: CancelState['status'];
    try {
      const response = await api<{ ok: boolean; runId: string }>(
        `/api/chat/${encodeURIComponent(runId)}/cancel`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentId }),
        },
      );
      result = response?.ok === true && response.runId === runId ? 'cancelled' : 'error';
    } catch (error) {
      result =
        error instanceof Error && error.message === 'workflow_follow_through_already_running'
          ? 'claimed'
          : 'error';
    }
    setCancel((current) => (current === attempt ? { runId, status: result } : current));
  };

  // The cancel receipt settles this stage immediately. The ordinary active-runs
  // poll still reconciles the transcript and can report a distinct successor.
  if (status === 'cancelled') return null;
  return (
    <ToolActivityCard
      activity={activity}
      waiting={waiting}
      live={!waiting}
      warning={warning}
      summaryContext={sourceLabel}
    >
      {!!minions?.length || recovery || cancelTarget ? (
        <>
          {!!minions?.length && (
            <BackgroundMinionList minions={minions} onOpenMinion={onOpenMinion} />
          )}
          {(recovery || cancelTarget) && (
            <div className="background-wait-details">
              {recovery && (
                <dl>
                  {recovery.diagnostic && (
                    <>
                      <dt>Diagnostic</dt>
                      <dd>{recovery.diagnostic}</dd>
                    </>
                  )}
                  <dt>Elapsed</dt>
                  <dd>
                    {recovery.elapsedMinutes < 1
                      ? 'Less than 1 min'
                      : `${recovery.elapsedMinutes} min`}
                  </dd>
                  <WaitTimestamp label="Last checked" value={recovery.lastCheckedAt} />
                  {warning && (
                    <>
                      <WaitTimestamp
                        label="Last successful check"
                        value={recovery.lastVerifiedAt}
                      />
                      <WaitTimestamp label="Unresolved since" value={recovery.unresolvedSince} />
                    </>
                  )}
                  <WaitTimestamp
                    label={warning ? 'Next retry scheduled' : 'Next check scheduled'}
                    value={recovery.nextRetryAt}
                  />
                </dl>
              )}
              {cancelTarget && status !== 'claimed' && (
                <button
                  className="secondary"
                  type="button"
                  onClick={cancelWait}
                  disabled={status === 'pending'}
                >
                  {status === 'pending' ? 'Cancelling wait…' : 'Cancel wait'}
                </button>
              )}
              {status === 'claimed' && (
                <p role="status">
                  This wait has already resumed and can no longer be cancelled here.
                </p>
              )}
              {status === 'error' && <p role="alert">Could not cancel the wait. Try again.</p>}
            </div>
          )}
        </>
      ) : null}
    </ToolActivityCard>
  );
}

function WaitTimestamp({ label, value }: { label: string; value: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <time dateTime={value}>{formatTime(value)}</time>
      </dd>
    </>
  );
}
