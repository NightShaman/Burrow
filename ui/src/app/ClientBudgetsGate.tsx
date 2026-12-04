import { useEffect, useState, type ReactNode } from 'react';
import { LoginPage } from '../features/auth/LoginPage';
import { getBasicAuthHeader } from './auth';
import { applyClientBudgets, clientBudgets } from './clientBudgets';

/** Resolve normal runtime tuning after authentication, before admission/cache consumers mount. */
export function ClientBudgetsGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let unauthorized = false;
    const timer = window.setTimeout(() => controller.abort(), clientBudgets.requestDeadlineMs);
    const authorization = getBasicAuthHeader();
    void fetch('/api/client-budgets', {
      headers: { accept: 'application/json', ...(authorization ? { authorization } : {}) },
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (response.status === 401) {
          unauthorized = true;
          if (!cancelled) setAuthRequired(true);
          return;
        }
        if (!response.ok) return;
        const body: unknown = await response.json();
        if (!cancelled && body && typeof body === 'object' && 'clientBudgets' in body)
          applyClientBudgets(body.clientBudgets);
      })
      .catch(() => {
        // Older/unavailable backends retain the safe defaults; this is optional tuning.
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (!cancelled && !unauthorized) setReady(true);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt]);
  if (authRequired)
    return (
      <LoginPage
        onAuthenticated={() => {
          setAuthRequired(false);
          setAttempt((value) => value + 1);
        }}
      />
    );
  return ready ? (
    children
  ) : (
    <div className="app-loading" aria-label="Loading">
      Loading…
    </div>
  );
}
