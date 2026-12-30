import type { ReactNode } from 'react';

export function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
    </label>
  );
}

export function SettingSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="setting-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function RequestFeedback({
  as: Tag = 'p',
  error = false,
  children,
}: {
  as?: 'p' | 'span';
  error?: boolean;
  children: ReactNode;
}) {
  return (
    <Tag role={error ? 'alert' : 'status'} className={error ? 'settings-request-error' : undefined}>
      {children}
    </Tag>
  );
}
