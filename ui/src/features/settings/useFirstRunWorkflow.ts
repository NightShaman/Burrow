import { confirmedImport, type Receipt } from './ImportAttempt';
import { useEffect, useRef, useState } from 'react';
import { api, importExport, importReceipt } from '../../app/api';
import { completeOperation } from '../../app/durableOperation';
import { agentIdFromName, setupOperation } from './setupOperation';
import type { AgentToolbarProps } from './AgentToolbar';

const importErrorMessage = (cause: unknown) =>
  cause instanceof Error && cause.message === 'import_password_required'
    ? 'Password required.'
    : cause instanceof Error
      ? `Could not import export: ${cause.message}`
      : 'Could not import export.';

type WorkflowOptions = Pick<
  AgentToolbarProps,
  | 'onSelect'
  | 'onAgentsChanged'
  | 'onModelConnectionsChanged'
  | 'onOperatorProfileChanged'
  | 'onSetupComplete'
> &
  Parameters<typeof setupOperation>[0] & {
    setError: (error: string) => void;
    setCelebrating: (celebrating: boolean) => void;
  };

/** First-run import and durable submission lifetime. Import continuations intentionally
 * retain the original unguarded behavior; cancellation invalidates setup submission only.
 * Do not add cancellation guards here as part of an ownership-only extraction.
 */
export function useFirstRunWorkflow({
  onSelect,
  onAgentsChanged,
  onModelConnectionsChanged,
  onOperatorProfileChanged,
  onSetupComplete,
  operatorName,
  operatorAvatar,
  name,
  avatar,
  soul,
  connectionId,
  model,
  setError,
  setCelebrating,
}: WorkflowOptions) {
  const setupOwner = useRef<object>({});
  useEffect(
    () => () => {
      setupOwner.current = {};
    },
    [],
  );
  const setupBusy = useRef(false);
  const [receipt, setReceipt] = useState<Receipt>(null);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState(false);
  const [importPayload, setImportPayload] = useState('');
  const [importPassword, setImportPassword] = useState('');
  const importInput = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<'idle' | 'creating'>('idle');
  const markSetupComplete = async () => {
    await onSetupComplete?.();
  };
  const finish = async () => {
    if (setupBusy.current) return;
    const key = 'hc.setupOperation';
    if (!localStorage.getItem(key) && (!operatorName.trim() || !agentIdFromName(name.trim()))) {
      setError('Operator and agent names are required.');
      return;
    }
    const owner = setupOwner.current;
    const current = () => setupOwner.current === owner;
    setupBusy.current = true;
    setState('creating');
    setError('');
    let pendingId = '';
    let saved = false;
    try {
      const payload = setupOperation({
        operatorName,
        operatorAvatar,
        name,
        avatar,
        soul,
        connectionId,
        model,
      });
      pendingId = payload.operationId;
      const result = await api<{ agent: { id: string } }>('/api/setup/operation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!result?.agent?.id) throw new Error('Missing setup confirmation');
      saved = true;
      completeOperation(key, payload.operationId);
      if (!current()) return;
      onOperatorProfileChanged?.(payload.operator);
      await Promise.all([onModelConnectionsChanged(), onAgentsChanged()]);
      if (!current()) return;
      await markSetupComplete();
      if (!current()) return;
      onSelect(result.agent.id);
      setCelebrating(true);
    } catch (cause) {
      const error = cause as { status?: number; code?: string } | null;
      const rejected =
        error?.status === 400 || (error?.status === 409 && error.code === 'agent_id_exists');
      if (pendingId && !saved && rejected) completeOperation(key, pendingId);
      if (current())
        setError(
          saved
            ? 'Setup saved, but refresh failed. Reload to continue.'
            : `Could not finish first-run setup: ${cause instanceof Error ? cause.message : 'Unknown error'}.${pendingId && !rejected ? ' Retry to recover the original submission.' : ''}`,
        );
    } finally {
      setupBusy.current = false;
      if (current()) setState('idle');
    }
  };
  const applyImport = async (payload: string, password?: string) => {
    setReceipt(null);
    let result: Record<string, unknown>;
    try {
      result = await importExport({
        payload,
        ...(password ? { password } : {}),
        confirm: true,
        conflictPolicy: 'replace',
      });
    } catch (cause) {
      const reported = (cause as { importReceipt?: Receipt } | null)?.importReceipt;
      setReceipt(reported ?? null);
      const message = importErrorMessage(cause);
      setError(
        message === 'Password required.' && !reported
          ? message
          : `${message} — Check for changes before trying again.`,
      );
      return;
    }
    const reported = importReceipt(result);
    if (!confirmedImport(result, reported)) {
      setReceipt(reported);
      setError('Could not confirm import. Check for changes before trying again.');
      return;
    }
    setImportPassword('');
    setImportPayload('');
    try {
      await Promise.all([onModelConnectionsChanged(), onAgentsChanged()]);
      await markSetupComplete();
      setImported(true);
      setCelebrating(true);
    } catch {
      setReceipt(reported);
      setError('Import complete, but setup could not finish. Reload before trying again.');
    }
  };
  const readImportFile = async (file?: File) => {
    if (!file) return;
    setReceipt(null);
    setImportPayload('');
    setImportPassword('');
    setError('');
    setImporting(true);
    try {
      let binary = '';
      new Uint8Array(await file.arrayBuffer()).forEach((byte) => {
        binary += String.fromCharCode(byte);
      });
      const payload = btoa(binary);
      const preview = await importExport({ payload }, true);
      if (preview.requiresPassword === true || preview.encrypted === true) {
        setImportPayload(payload);
        return;
      }
      await applyImport(payload);
    } catch (cause) {
      setError(importErrorMessage(cause));
    } finally {
      setImporting(false);
    }
  };
  const submitProtectedImport = async () => {
    if (!importPayload || !importPassword.trim()) {
      setError('Enter the password for this export.');
      return;
    }
    setError('');
    setImporting(true);
    try {
      await applyImport(importPayload, importPassword);
    } finally {
      setImporting(false);
    }
  };
  const resetWorkflow = () => {
    setReceipt(null);
    setupOwner.current = {};
    setImportPayload('');
    setImportPassword('');
    setImporting(false);
    setImported(false);
    if (importInput.current) importInput.current.value = '';
  };
  return {
    importing,
    receipt,
    imported,
    importPayload,
    importPassword,
    setImportPassword,
    importInput,
    state,
    finish,
    readImportFile,
    submitProtectedImport,
    resetWorkflow,
  };
}
