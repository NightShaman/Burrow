import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  loadModManagement,
  loadSecretReferencePage,
  modManagementAction,
  type NormalizedModManagement,
  type SecretReference,
} from './modManagementApi';

const compatibleCredentialTypes = new Set(['credential', 'secret', 'token', 'password']);

function sourceIdentity(value: string) {
  try {
    const url = new URL(value);
    return {
      host: url.hostname.toLowerCase(),
      owner: url.pathname.split('/').filter(Boolean)[0]?.toLowerCase() ?? '',
    };
  } catch {
    return { host: '', owner: '' };
  }
}

function credentialText(item: SecretReference) {
  return [item.label, item.type, item.username, item.url, item.service]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

export function rankSecretReferences(
  items: SecretReference[],
  query: string,
  sourceUrl: string,
  username: string,
) {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const { host, owner } = sourceIdentity(sourceUrl);
  const expectedUsername = username.trim().toLowerCase();
  return items
    .filter((item) => compatibleCredentialTypes.has(item.type))
    .filter((item) => terms.every((term) => credentialText(item).includes(term)))
    .map((item) => {
      const text = credentialText(item);
      let score = 0;
      if (host && (text.includes(host) || text.includes(host.replace(/^www\./u, '')))) score += 12;
      if (owner && text.includes(owner)) score += 6;
      if (expectedUsername && item.username?.toLowerCase() === expectedUsername) score += 4;
      if (item.type === 'token' || item.type === 'password') score += 2;
      return { item, score };
    })
    .sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label))
    .map(({ item }) => item);
}

export function useSourcesCredentials(
  section: 'installed' | 'sources' | 'automatic-checks',
  state: NormalizedModManagement,
  setState: Dispatch<SetStateAction<NormalizedModManagement>>,
  setBusy: Dispatch<SetStateAction<string | null>>,
  setError: Dispatch<SetStateAction<string | null>>,
  refreshManagement: () => Promise<void>,
) {
  const [sourceUrl, setSourceUrl] = useState('');
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [usernameOverride, setSourceUsername] = useState<string>();
  const [secretReferences, setSecretReferences] = useState<SecretReference[]>([]);
  const [selectedSecretReference, setSelectedSecretReference] = useState<SecretReference | null>(
    null,
  );
  // Only an untouched field follows the selection. Clearing it is an explicit override.
  const sourceUsername = usernameOverride ?? selectedSecretReference?.username ?? '';
  const [credentialPage, setCredentialPage] = useState({
    loaded: false,
    nextCursor: null as string | null,
    loading: false,
    error: null as 'unavailable' | 'stale' | null,
  });
  const pageRequest = useRef<AbortController | null>(null);
  const pagingSupported = state.secretReferencePages === 1;
  const requestCredentialPage = useCallback(
    async (cursor: string | null, lastReference?: string) => {
      if (pageRequest.current) return;
      const controller = new AbortController();
      pageRequest.current = controller;
      setCredentialPage((page) => ({ ...page, loading: true, error: null }));
      try {
        const { references, nextCursor } = await loadSecretReferencePage(cursor, controller.signal);
        if (controller.signal.aborted) return;
        if (
          lastReference !== undefined &&
          (!references[0] || references[0].reference <= lastReference)
        ) {
          throw new Error('Invalid credential continuation');
        }
        setSecretReferences((current) =>
          cursor === null ? references : [...current, ...references],
        );
        setCredentialPage({ loaded: true, nextCursor, loading: false, error: null });
      } catch (cause) {
        if (controller.signal.aborted) return;
        const failure = cause as { status?: number; code?: string } | null;
        const stale =
          cursor !== null &&
          failure?.status === 409 &&
          failure.code === 'secret_reference_cursor_stale';
        if (failure?.status !== undefined && failure.status < 500 && failure.status !== 429) {
          setSecretReferences([]);
          setSelectedSecretReference(null);
          setCredentialPage({
            loaded: false,
            nextCursor: null,
            loading: false,
            error: stale ? 'stale' : 'unavailable',
          });
        } else {
          setCredentialPage((page) => ({ ...page, loading: false, error: 'unavailable' }));
        }
      } finally {
        if (pageRequest.current === controller) pageRequest.current = null;
      }
    },
    [],
  );
  const [credentialPickerOpen, setCredentialPickerOpen] = useState(false);
  const [credentialQuery, setCredentialQuery] = useState('');
  const [credentialVisibleCount, setCredentialVisibleCount] = useState(100);
  const [activeCredentialIndex, setActiveCredentialIndex] = useState(0);
  const credentialPickerRef = useRef<HTMLDivElement>(null);
  const credentialSearchRef = useRef<HTMLInputElement>(null);
  const sourceSecretRef = useRef<HTMLInputElement>(null);
  // Do not retain the secret in React state or browser storage. Wipe the DOM field on unmount.
  useEffect(() => {
    const input = sourceSecretRef.current;
    return () => {
      if (input) input.value = '';
    };
  }, []);
  useEffect(() => {
    setCredentialPage({ loaded: false, nextCursor: null, loading: false, error: null });
    setSecretReferences([]);
    if (!pagingSupported) setSelectedSecretReference(null);
    if (section !== 'sources') {
      setCredentialPickerOpen(false);
      return;
    }
    if (pagingSupported) void requestCredentialPage(null);
    return () => {
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [section, pagingSupported, requestCredentialPage]);
  useEffect(() => {
    if (!credentialPickerOpen) return;
    const close = (event: PointerEvent) => {
      if (!credentialPickerRef.current?.contains(event.target as Node))
        setCredentialPickerOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [credentialPickerOpen]);

  const selectedSource = state.sources.find((source) => source.id === selectedSourceId) ?? null;
  useEffect(() => {
    if (selectedSourceId && !selectedSource) setSelectedSourceId(null);
  }, [selectedSourceId, selectedSource]);
  const rankedSecretReferences = useMemo(
    () =>
      rankSecretReferences(
        secretReferences,
        credentialQuery,
        selectedSource?.url ?? sourceUrl,
        sourceUsername,
      ),
    [credentialQuery, secretReferences, selectedSource?.url, sourceUrl, sourceUsername],
  );
  const visibleSecretReferences = rankedSecretReferences.slice(0, credentialVisibleCount);
  useEffect(() => {
    setActiveCredentialIndex(0);
    setCredentialVisibleCount(100);
  }, [credentialQuery, sourceUrl, sourceUsername, selectedSourceId]);
  const credentialIndex = Math.min(
    activeCredentialIndex,
    Math.max(visibleSecretReferences.length - 1, 0),
  );

  const chooseSecretReference = (item: SecretReference) => {
    setSelectedSecretReference(item);
    if (sourceSecretRef.current) sourceSecretRef.current.value = '';
    setCredentialPickerOpen(false);
    setCredentialQuery('');
  };
  const openCredentialPicker = (focusSearch = true) => {
    setCredentialPickerOpen(true);
    if (focusSearch) window.setTimeout(() => credentialSearchRef.current?.focus(), 0);
  };
  const credentialPickerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setCredentialPickerOpen(false);
      sourceSecretRef.current?.focus();
      return;
    }
    if (event.key === 'Enter') event.preventDefault();
    if (!visibleSecretReferences.length) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const nextIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? visibleSecretReferences.length - 1
            : (credentialIndex +
                (event.key === 'ArrowDown' ? 1 : -1) +
                visibleSecretReferences.length) %
              visibleSecretReferences.length;
      setActiveCredentialIndex(nextIndex);
      credentialPickerRef.current
        ?.querySelector(`#mod-source-credential-${nextIndex}`)
        ?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      chooseSecretReference(visibleSecretReferences[credentialIndex]);
    }
  };

  const removeStoredCredential = async () => {
    if (!selectedSource?.credential?.configured) return;
    setBusy('source-credential');
    setError(null);
    try {
      await modManagementAction(
        `/api/mod-management/sources/${encodeURIComponent(selectedSource.id)}/credential`,
        { method: 'DELETE' },
      );
      setSelectedSecretReference(null);
      setSourceUsername(undefined);
      if (sourceSecretRef.current) sourceSecretRef.current.value = '';
      setState(await loadModManagement());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not remove the stored credential.');
    } finally {
      setBusy(null);
    }
  };

  const addSource = async () => {
    const url = selectedSource?.url ?? sourceUrl.trim();
    if (!url) return false;
    const resolvedUsername =
      usernameOverride === undefined ? sourceUsername : usernameOverride.trim();
    const secret = sourceSecretRef.current?.value ?? '';
    const credential = secret || selectedSecretReference?.reference || '';
    if (resolvedUsername || credential) {
      if (!/^https:\/\/[^/]+/i.test(url)) {
        setError(
          'Private repository credentials are supported only for HTTPS Git URLs. Configure SSH access on the Core service account instead.',
        );
        return false;
      }
      if (resolvedUsername && !credential) {
        setError('Enter a password or access token when specifying a private repository username.');
        return false;
      }
    }
    const body = JSON.stringify({
      url,
      ...(credential
        ? {
            auth: {
              ...(resolvedUsername ? { username: resolvedUsername } : {}),
              token: credential,
            },
          }
        : {}),
    });
    setBusy('source');
    setError(null);
    let submitted = false;
    let discoveryError = false;
    try {
      await modManagementAction('/api/mod-management/sources', { method: 'POST', body });
      submitted = true;
    } catch {
      // Core may retain the source even if discovery failed. Reload before
      // reporting the outcome rather than implying nothing was saved.
      discoveryError = true;
    }
    if (submitted) {
      if (!selectedSource) setSourceUrl('');
      setSourceUsername(undefined);
      setSelectedSecretReference(null);
      if (sourceSecretRef.current) sourceSecretRef.current.value = '';
    }
    try {
      const next = await loadModManagement();
      setState(next);
      if (discoveryError) {
        const retained = next.sources.find((source) => source.url === url);
        setError(
          retained
            ? `Source saved, but discovery failed. ${retained.error || 'See the configured source status for details.'}`
            : 'Could not add mod source. Check the repository URL and credentials.',
        );
      }
    } catch {
      setError(
        submitted
          ? 'Source added, but the catalog could not be refreshed. Refresh sources to see its status.'
          : 'Could not confirm whether the source was saved. Catalog refresh failed; check configured sources before retrying.',
      );
    } finally {
      setBusy(null);
    }
    return submitted;
  };

  const selectSource = (source: { id: string; url: string }) => {
    const selecting = selectedSourceId !== source.id;
    setSelectedSourceId(selecting ? source.id : null);
    setSourceUrl(selecting ? source.url : '');
    setSourceUsername(undefined);
    setSelectedSecretReference(null);
    setCredentialPickerOpen(false);
    if (sourceSecretRef.current) sourceSecretRef.current.value = '';
  };

  return {
    selectSource,
    sourceUrl,
    setSourceUrl,
    selectedSourceId,
    setSelectedSourceId,
    sourceUsername,
    setSourceUsername,
    secretReferences,
    selectedSecretReference,
    setSelectedSecretReference,
    credentialPage,
    pagingSupported,
    advanceCredentialPage: () => {
      credentialSearchRef.current?.focus();
      if (!pagingSupported) {
        void refreshManagement();
        return;
      }
      void requestCredentialPage(credentialPage.nextCursor, secretReferences.at(-1)?.reference);
    },
    credentialPickerOpen,
    setCredentialPickerOpen,
    credentialQuery,
    setCredentialQuery,
    activeCredentialIndex: credentialIndex,
    setActiveCredentialIndex,
    credentialPickerRef,
    credentialSearchRef,
    sourceSecretRef,
    selectedSource,
    rankedSecretReferences,
    visibleSecretReferences,
    showMoreCredentials: () => {
      setCredentialVisibleCount((count) => count + 100);
      // The final page removes its button; keep keyboard navigation in the combobox.
      credentialSearchRef.current?.focus();
    },
    chooseSecretReference,
    openCredentialPicker,
    credentialPickerKeyDown,
    removeStoredCredential,
    addSource,
  };
}
