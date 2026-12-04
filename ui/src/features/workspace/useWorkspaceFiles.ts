import { secureUuid } from '../../app/secureUuid';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { api } from '../../app/api';
import type { FileNode, Tab } from '../../app/types';
import { usePolling } from '../../app/usePolling';

type WorkspaceFile = { path: string; type: 'file' | 'directory' };
type WorkspaceFilesPage = {
  files: WorkspaceFile[];
  complete: boolean;
  nextCursor: string | null;
};
type UseWorkspaceFilesOptions = {
  tabs?: Tab[];
  selectedAgentId: string;
  setTabs: Dispatch<SetStateAction<Tab[]>>;
  setActiveTabId: Dispatch<SetStateAction<string>>;
  pollingEnabled?: boolean;
};

export function useWorkspaceFiles({
  tabs,
  selectedAgentId,
  setTabs,
  setActiveTabId,
  pollingEnabled = true,
}: UseWorkspaceFilesOptions) {
  const pendingLoads = useRef(new Map<string, Tab>());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [workspaceFiles, setWorkspaceFiles] = useState<FileNode[]>([]);
  const [workspaceListingError, setWorkspaceListingError] = useState<string | null>(null);
  const [workspaceListingStale, setWorkspaceListingStale] = useState(false);
  const hasCompleteListing = useRef(false);
  const selectedAgentRef = useRef(selectedAgentId);
  selectedAgentRef.current = selectedAgentId;
  const workspaceListingRef = useRef<WorkspaceFile[]>([]);
  useEffect(() => {
    workspaceListingRef.current = [];
    hasCompleteListing.current = false;
    setWorkspaceListingError(null);
    setWorkspaceListingStale(false);
    setWorkspaceFiles([]);
  }, [selectedAgentId]);
  const refreshWorkspaceFiles = useCallback(
    async (agentId: string, shouldCommit: () => boolean = () => true, signal?: AbortSignal) => {
      const canCommit = () => shouldCommit() && selectedAgentRef.current === agentId;
      try {
        const files: WorkspaceFile[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | null = null;
        do {
          if (signal?.aborted || !canCommit()) return;
          const query = new URLSearchParams({ agentId, scope: 'agent', limit: '1000' });
          if (cursor !== null) query.set('cursor', cursor);
          const page = await api<WorkspaceFilesPage>(`/api/workspace/files?${query}`, { signal });
          if (signal?.aborted || !canCommit()) return;
          if (!Array.isArray(page.files) || typeof page.complete !== 'boolean') {
            throw new Error('Invalid workspace listing page.');
          }
          files.push(...page.files);
          if (page.complete) {
            if (page.nextCursor !== null) throw new Error('Invalid completed workspace listing.');
            break;
          }
          if (
            !page.files.length ||
            typeof page.nextCursor !== 'string' ||
            !page.nextCursor.trim() ||
            seenCursors.has(page.nextCursor)
          ) {
            throw new Error('Workspace listing continuation did not advance.');
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        } while (true);
        if (!canCommit()) return;
        hasCompleteListing.current = true;
        setWorkspaceListingError(null);
        setWorkspaceListingStale(false);
        if (sameWorkspaceListing(workspaceListingRef.current, files)) return;
        workspaceListingRef.current = files;
        setWorkspaceFiles(fileTreeFromPaths(files));
      } catch (error) {
        if (canCommit()) {
          // Never expose response bodies, server paths or raw transport errors.
          setWorkspaceListingError('Could not refresh workspace files.');
          setWorkspaceListingStale(hasCompleteListing.current);
        }
        throw error;
      }
    },
    [],
  );
  usePolling(
    async (isCancelled, signal) => {
      if (!selectedAgentId) {
        if (!isCancelled()) setWorkspaceFiles([]);
        return;
      }
      try {
        await refreshWorkspaceFiles(selectedAgentId, () => !isCancelled(), signal);
      } catch {
        /* Keep last known tree. */
      }
    },
    2_000,
    pollingEnabled,
    selectedAgentId,
  );
  const openFile = useCallback(
    async (file: FileNode) => {
      if (file.type !== 'file' || !selectedAgentId) return;
      const agentId = selectedAgentId;
      const tabId = `${agentId}:${file.path}`;
      setActiveTabId(tabId);
      const existing = tabsRef.current?.find((tab) => tab.id === tabId);
      if (existing?.fileLoaded) return;
      const pending = pendingLoads.current.get(tabId);
      if (pending) {
        // Only an explicit open recreates a closed loading tab; completion never does.
        setTabs((all) => (all.some((tab) => tab.id === tabId) ? all : [...all, pending]));
        return;
      }
      const loadId = secureUuid();
      const loadingTab: Tab = {
        id: tabId,
        path: file.path,
        label: file.name,
        kind: 'file',
        content: '',
        fileLoadId: loadId,
        fileLoaded: false,
        fileLoading: true,
        workspaceAgentId: agentId,
      };
      pendingLoads.current.set(tabId, loadingTab);
      setTabs((all) =>
        all.some((tab) => tab.id === tabId)
          ? all.map((tab) =>
              tab.id === tabId
                ? { ...tab, fileLoadId: loadId, fileLoading: true, fileError: undefined }
                : tab,
            )
          : [...all, loadingTab],
      );
      try {
        const { content } = await api<{ content: string }>(
          `/api/workspace/file?agentId=${encodeURIComponent(agentId)}&scope=agent&path=${encodeURIComponent(file.path)}`,
        );
        setTabs((all) =>
          all.map((tab) =>
            tab.id === tabId &&
            tab.fileLoadId === loadId &&
            tab.content === (existing?.content ?? '')
              ? {
                  ...tab,
                  content,
                  fileLoaded: true,
                  fileLoading: false,
                  fileError: undefined,
                  savedContent: content,
                }
              : tab,
          ),
        );
      } catch (error) {
        setTabs((all) =>
          all.map((tab) =>
            tab.id === tabId &&
            tab.fileLoadId === loadId &&
            tab.content === (existing?.content ?? '')
              ? {
                  ...tab,
                  fileLoading: false,
                  fileError: `Could not read ${file.path}: ${(error as Error).message}`,
                }
              : tab,
          ),
        );
      } finally {
        pendingLoads.current.delete(tabId);
      }
    },
    [selectedAgentId, setActiveTabId, setTabs],
  );
  const saveFile = useCallback(
    async (tab: Tab, content: string) => {
      if (!tab.workspaceAgentId || !tab.path)
        throw new Error('No agent workspace file is selected.');
      if (!tab.fileLoaded || tab.fileLoading || tab.fileError)
        throw new Error('Workspace file is not loaded.');
      const result = await api<{ content: string }>('/api/workspace/file', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: tab.workspaceAgentId,
          scope: 'agent',
          path: tab.path,
          content,
        }),
      });
      setTabs((all) =>
        all.map((item) =>
          item.id === tab.id
            ? {
                ...item,
                content: item.content === tab.content ? result.content : item.content,
                savedContent: result.content,
              }
            : item,
        ),
      );
    },
    [setTabs],
  );
  return {
    workspaceFiles,
    workspaceListingError,
    workspaceListingStale,
    refreshWorkspaceFiles,
    openFile,
    saveFile,
  };
}
function sameWorkspaceListing(current: WorkspaceFile[], next: WorkspaceFile[]) {
  return (
    current.length === next.length &&
    current.every(
      (file, index) => file.path === next[index]?.path && file.type === next[index]?.type,
    )
  );
}
function fileTreeFromPaths(files: WorkspaceFile[]): FileNode[] {
  const root: FileNode[] = [];
  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    let level = root;
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      const path = parts.slice(0, index + 1).join('/');
      const isLeaf = index === parts.length - 1;
      let node = level.find((item) => item.name === name);
      if (!node) {
        node = {
          name,
          path,
          type: isLeaf ? file.type : 'directory',
          ...(isLeaf && file.type === 'file' ? {} : { children: [] }),
        };
        level.push(node);
      }
      if (!isLeaf) level = node.children ?? (node.children = []);
    }
  }
  return root;
}
