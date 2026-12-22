import { useEffect, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { api, fetchApi, type SessionTurn } from '../../app/api';
import { referenceText, type Reference } from '../../app/references';
import type { Agent } from '../../app/types';
import { ArtifactOutput } from '../forge/ForgePage';
import { ArchiveChatTurn } from './ArchiveReaders';
import './archive.css';

type SavedArtifact = { id: string; name: string; mimeType: string; downloadUrl: string };
type RecordResponse = { ok: boolean; turn?: SessionTurn; artifact?: SavedArtifact };
const fetchMedia = (path: string, init?: RequestInit) =>
  fetchApi(path, { ...init, redirect: 'error' });

// A keyed reader fetches only the selected original, not a guessed page or another
// conversation. The caller's active transcript, drafts and scroll remain mounted.
export default function ReferenceReader({
  target,
  agents,
  operatorName,
  close,
}: {
  target: Extract<Reference, { kind: 'message' | 'group' | 'forge' }>;
  agents: Agent[];
  operatorName: string;
  close: () => void;
}) {
  const [record, setRecord] = useState<RecordResponse>();
  const body = useRef<HTMLDivElement>(null);
  const token = referenceText(target);
  useEffect(() => {
    const abort = new AbortController();
    void api<RecordResponse>(`/api/references?reference=${encodeURIComponent(token)}`, {
      signal: abort.signal,
      redirect: 'error',
      cache: 'no-store',
    })
      .then((data) => {
        if (!abort.signal.aborted) setRecord(data || { ok: false });
      })
      .catch(() => {
        if (!abort.signal.aborted) setRecord({ ok: false });
      });
    return () => abort.abort();
  }, [token]);
  useEffect(() => {
    body.current?.querySelector('article')?.scrollIntoView?.({ block: 'nearest' });
  }, [record]);
  function content() {
    if (!record) return <p role="status">Loading…</p>;
    const unavailable = <p role="alert">This record is unavailable.</p>;
    if (!record.ok) return unavailable;
    if (target.kind === 'forge') {
      const artifact = record.artifact;
      const path = `/api/forge/jobs/${target.jobId}/artifacts/${target.id}`;
      if (!artifact || artifact.id !== target.id || artifact.downloadUrl !== path)
        return unavailable;
      return (
        <ArtifactOutput
          artifact={{
            ...artifact,
            kind: artifact.mimeType.split('/')[0],
            previewUrl: path,
            sizeBytes: 0,
          }}
          fetchMedia={fetchMedia}
        />
      );
    }
    if (record.turn?.id !== target.id) return unavailable;
    const names = new Map(agents.map((a) => [a.resourceId ?? a.id, a.name]));
    const agent = target.kind === 'message' ? target.agentId : null;
    return (
      <ArchiveChatTurn
        passive
        turn={record.turn}
        reference={target}
        agentNames={names}
        sessionAgentName={agent ? (names.get(agent) ?? agent) : 'Group chat'}
        sessionAgentId={agent}
        operatorName={operatorName}
        isGroup={!agent}
        bodyReady
      />
    );
  }
  return (
    <AccessibleModal
      className="reference-reader"
      role="dialog"
      aria-modal="true"
      aria-label="Referenced record"
      onClose={close}
    >
      <header>
        <strong>
          {target.kind === 'forge'
            ? 'Forge artifact'
            : target.kind === 'group'
              ? 'Group message'
              : 'Private message'}
        </strong>
        <button type="button" className="secondary" onClick={close}>
          Close
        </button>
      </header>
      <div ref={body}>{content()}</div>
    </AccessibleModal>
  );
}
