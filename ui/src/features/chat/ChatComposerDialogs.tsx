import { AccessibleModal } from '../../app/AccessibleModal';

type SessionComposer = {
  isOpen: boolean;
  isCreating: boolean;
  name: string;
  error: string;
  close: () => void;
  setName: (name: string) => void;
  create: () => Promise<void>;
};

export function ChatComposerDialogs({ session }: { session: SessionComposer }) {
  return (
    <>
      {session.isOpen && (
        <div className="session-dialog-backdrop" role="presentation" onMouseDown={session.close}>
          <AccessibleModal
            className="session-dialog"
            role="dialog"
            aria-labelledby="new-session-title"
            onMouseDown={(event) => event.stopPropagation()}
            onClose={() => {
              if (!session.isCreating) session.close();
            }}
          >
            <header>
              <div>
                <span className="eyebrow">SESSIONS</span>
                <h2 id="new-session-title">New session</h2>
              </div>
              <button
                className="session-dialog-close"
                type="button"
                aria-label="Close new session"
                onClick={session.close}
                disabled={session.isCreating}
              >
                ×
              </button>
            </header>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void session.create();
              }}
            >
              <label htmlFor="new-session-name">Session name</label>
              <input
                id="new-session-name"
                autoFocus
                value={session.name}
                onChange={(event) => session.setName(event.target.value)}
                placeholder="planning"
                disabled={session.isCreating}
              />
              {session.error && (
                <p className="session-dialog-error" role="alert">
                  {session.error}
                </p>
              )}
              <footer>
                <button
                  className="secondary"
                  type="button"
                  onClick={session.close}
                  disabled={session.isCreating}
                >
                  Cancel
                </button>
                <button
                  className="primary"
                  type="submit"
                  disabled={session.isCreating || !session.name.trim()}
                >
                  {session.isCreating ? 'Creating…' : 'Create session'}
                </button>
              </footer>
            </form>
          </AccessibleModal>
        </div>
      )}
    </>
  );
}
