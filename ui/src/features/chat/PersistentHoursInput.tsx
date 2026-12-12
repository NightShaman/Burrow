import { useId, useState } from 'react';

const MIN_HOURS = 1;
const MAX_HOURS = 24;

export function parsePersistentHours(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const hours = Number(value);
  return hours >= MIN_HOURS && hours <= MAX_HOURS ? hours : null;
}

type HoursInputProps = {
  label: string;
  visibleLabel?: boolean;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onStep: (value: number) => void;
  onCommit?: () => void;
};

export function PersistentHoursInput({
  label,
  visibleLabel,
  value,
  disabled,
  onChange,
  onStep,
  onCommit,
}: HoursInputProps) {
  const id = useId();
  const hours = parsePersistentHours(value);
  return (
    <div
      className="persistent-hours-field"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onCommit?.();
      }}
    >
      {visibleLabel && <label htmlFor={id}>{label}</label>}
      <div className="persistent-hours-input">
        <button
          className="secondary"
          type="button"
          aria-label={`Decrease ${label.toLowerCase()} by one hour`}
          disabled={disabled || hours === null || hours === MIN_HOURS}
          onClick={() => hours !== null && onStep(hours - 1)}
        >
          −
        </button>
        <input
          id={id}
          className="chat-compact-select"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          aria-label={visibleLabel ? undefined : label}
          aria-describedby={`${id}-range`}
          aria-invalid={hours === null || undefined}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && onCommit && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onCommit();
            }
          }}
        />
        <span aria-hidden="true">h</span>
        <span id={`${id}-range`} className="sr-only">
          Whole hours, 1 to 24
        </span>
        <button
          className="secondary"
          type="button"
          aria-label={`Increase ${label.toLowerCase()} by one hour`}
          disabled={disabled || hours === null || hours === MAX_HOURS}
          onClick={() => hours !== null && onStep(hours + 1)}
        >
          +
        </button>
      </div>
    </div>
  );
}

export function PersistentRunDuration({
  hours,
  disabled,
  onSave,
}: {
  hours: number;
  disabled: boolean;
  onSave: (hours: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (next: number | null) => {
    setDraft(null);
    if (!disabled && next !== null && next !== hours) onSave(next);
  };
  return (
    <PersistentHoursInput
      label="Run duration"
      visibleLabel
      value={draft ?? String(hours)}
      disabled={disabled}
      onChange={setDraft}
      onStep={commit}
      onCommit={() => {
        if (draft !== null) commit(parsePersistentHours(draft));
      }}
    />
  );
}
