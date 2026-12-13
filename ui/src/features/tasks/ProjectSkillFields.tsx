import { useEffect, useState } from 'react';
import { listProjectSkills } from './projectSkills';

export function ProjectSkillFields({
  ids,
  onChange,
  disabled,
}: {
  ids: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const [skills, setSkills] = useState<Awaited<ReturnType<typeof listProjectSkills>>>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void listProjectSkills(controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setSkills(items);
      },
      () => {
        if (!controller.signal.aborted) setError('Could not load the skills library.');
      },
    );
    return () => controller.abort();
  }, [attempt]);
  const names = new Map(skills?.map(({ id, name }) => [id, name]));
  return (
    <fieldset className="project-paths" disabled={disabled}>
      <legend>Project skills</legend>
      {error ? (
        <div>
          <p className="hint" role="status">
            {error}
          </p>
          <button
            type="button"
            onClick={() => {
              setError('');
              setAttempt(attempt + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : !skills ? (
        <p className="hint" role="status">
          Loading skills…
        </p>
      ) : (
        <>
          {!names.size && !ids.length && <p className="hint">No skills in the library.</p>}
          <div className="project-skill-options">
            {[...new Set([...names.keys(), ...ids])].map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={ids.includes(id)}
                  onChange={(event) =>
                    onChange(
                      event.target.checked ? [...ids, id] : ids.filter((item) => item !== id),
                    )
                  }
                />
                {names.get(id) ?? `${id} (unavailable)`}
              </label>
            ))}
          </div>
        </>
      )}
    </fieldset>
  );
}
