import { useState } from 'react';
import { ImagePreview } from '../../app/ImagePreview';

const labels = {
  outputFormat: 'Format',
  size: 'Size',
  frameCount: 'Frames',
  frameDurationMs: 'Frame duration (ms)',
  workflow: 'Workflow',
  durationSeconds: 'Duration (s)',
  aspectRatio: 'Aspect ratio',
  resolution: 'Resolution',
};
const kinds = {
  portrait: 'Agent portrait',
  sheet: 'Reference sheet',
  operator: 'Operator portrait',
  chat: 'Chat attachment',
  artifact: 'Forge image',
  private: 'Private Mod reference',
};
type Reference = {
  kind: keyof typeof kinds;
  agentId?: string;
  name?: string;
  fileName?: string;
  role?: string;
  customRole?: string;
  jobId?: string;
  artifactId?: string;
  id?: string;
  sha256?: string;
};
export type ForgeInputs = {
  implicitSelection?: boolean;
  imageOptions?: Partial<Record<keyof typeof labels, string | number>>;
  videoOptions?: Partial<Record<keyof typeof labels, string | number>>;
  references: Reference[];
};

function ReferenceRow({ item, jobId, index }: { item: Reference; jobId: string; index: number }) {
  const [failed, setFailed] = useState(false);
  const label = [kinds[item.kind], item.name || item.agentId, item.customRole || item.role]
    .filter(Boolean)
    .join(' · ');
  return (
    <li>
      <div className="forge-input-reference">
        {item.kind !== 'private' &&
          (failed || !item.sha256 ? (
            <small>Preview unavailable</small>
          ) : (
            <ImagePreview
              loading="lazy"
              alt={label}
              src={`/api/forge/jobs/${encodeURIComponent(jobId)}/references/${index}`}
              onError={() => setFailed(true)}
            />
          ))}
        <div>
          <strong>{label}</strong>
          {item.fileName && <div>{item.fileName}</div>}
          {(item.id || item.jobId || item.sha256) && (
            <details>
              <summary>Source details</summary>
              {item.agentId && <div>Agent: {item.agentId}</div>}
              {item.id && <div>Image: {item.id}</div>}
              {item.jobId && (
                <div>
                  Job: {item.jobId} · Artifact: {item.artifactId}
                </div>
              )}
              {item.sha256 && <div>SHA-256: {item.sha256}</div>}
            </details>
          )}
        </div>
      </div>
    </li>
  );
}

export function ForgeArchiveInputs({ inputs, jobId }: { inputs?: ForgeInputs; jobId: string }) {
  const options = { ...inputs?.imageOptions, ...inputs?.videoOptions };
  return (
    <>
      <h3>Generation Options</h3>
      {!inputs ? (
        <p>Options and references were not recorded for this run.</p>
      ) : (
        <>
          <dl className="tiddle-card-details">
            <div>
              <dt>Model selection</dt>
              <dd>
                {inputs.implicitSelection === undefined
                  ? 'Not recorded'
                  : inputs.implicitSelection
                    ? 'Mode default'
                    : 'Explicit'}
              </dd>
            </div>
            {Object.keys(options).length === 0 && (
              <div>
                <dt>Output</dt>
                <dd>No overrides recorded</dd>
              </div>
            )}
            {(Object.keys(labels) as (keyof typeof labels)[]).map(
              (key) =>
                options[key] != null && (
                  <div key={key}>
                    <dt>{labels[key]}</dt>
                    <dd>{options[key]}</dd>
                  </div>
                ),
            )}
          </dl>
          <h3>References</h3>
          {inputs.references.length ? (
            <ol className="forge-input-list">
              {inputs.references.map((item, index) => (
                <ReferenceRow key={`${jobId}:${index}`} item={item} jobId={jobId} index={index} />
              ))}
            </ol>
          ) : (
            <p>No references recorded.</p>
          )}
        </>
      )}
    </>
  );
}
