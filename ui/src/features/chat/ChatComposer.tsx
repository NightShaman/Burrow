import { modSpeaker, useModDirectory } from '../../app/modSpeaker';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent, RefObject } from 'react';
import {
  api,
  textFromChatValue,
  type ChatAttachment,
  type ChatReplyReference,
  type SessionTurn,
} from '../../app/api';
const EmojiPicker = lazy(() =>
  import('./EmojiPicker').then(({ EmojiPicker }) => ({ default: EmojiPicker })),
);

import { intentLabels, type BusyIntent } from './chatInputs';
import { ComposerInput, type ComposerInputHandle } from './ComposerInput';
import { composerHasContent } from './composerBlocks';
import { ChatReplyQuote } from './ChatReplyQuote';

type ProjectOption = { id: string; name: string; description?: string };

const CHAT_COMMANDS = [
  { name: 'compact', usage: '/compact', description: 'Compact session context.' },
  { name: 'help', usage: '/help', description: 'List available chat commands.' },
  {
    name: 'context',
    usage: '/context [full]',
    description: 'Show context capacity, or the full provider context.',
  },
  { name: 'status', usage: '/status', description: 'Show runtime and active-run status.' },
  { name: 'new', usage: '/new', description: 'Start a fresh conversation generation.' },
  { name: 'stop', usage: '/stop', description: 'Cancel the active run in this session.' },
] as const;

export function isComposerSlashCommand(value: string) {
  const name = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?\s*$/u.exec(value.trim())?.[1];
  return Boolean(name && CHAT_COMMANDS.some((command) => command.name === name.toLowerCase()));
}

function commandQuery(value: string) {
  const match = value.match(/^\/([A-Za-z0-9_-]*)$/u);
  return match ? match[1].toLowerCase() : null;
}

export function projectContextQuery(value: string): string | null {
  const match = /^\$project(?:\s+(.*))?\s*$/iu.exec(value);
  return match ? (match[1] ?? '').trim() : null;
}

type ChatComposerProps = {
  /** Operational integrations are opt-out for shared fictional chat surfaces. */
  commandsEnabled?: boolean;
  projectContextEnabled?: boolean;
  activeProjectId?: string | null;
  onProjectChange?: (projectId: string | null) => Promise<void>;
  onChatSettings?: () => void;
  chatSettingsOpen?: boolean;
  inputRef?: RefObject<ComposerInputHandle | null>;
  reply?: ChatReplyReference;
  replyBlockedReason?: string;
  onDismissReply?: () => void;
  draft: string;
  setDraft: (value: string) => void;
  attached: ChatAttachment[];
  onAttach: (files: File[]) => void;
  attachmentDisabledReason?: string;
  onRemoveAttachment: (index: number) => void;
  disabled?: boolean;
  sendDisabled?: boolean;
  steeringActive?: boolean;
  busyIntent?: BusyIntent;
  onIntentChange?: (intent: BusyIntent) => void;
  showIntent?: boolean;
  canSteer?: boolean;
  canAskSide?: boolean;
  onSend: () => void;
  onCancel?: () => void;
  onResumeQueue?: () => void;
  resumeQueueDisabled?: boolean;
  placeholder: string;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  conversationTurns?: SessionTurn[];
  selectedAgentId?: string;
  resourceAgentId?: string;
  sessionId?: string;
  assistantName?: string;
  operatorName?: string;
  agentNames?: ReadonlyMap<string, string>;
};

export function ChatComposer({
  commandsEnabled = true,
  projectContextEnabled = true,
  activeProjectId,
  onProjectChange,
  onChatSettings,
  chatSettingsOpen,
  inputRef,
  reply,
  replyBlockedReason,
  onDismissReply,
  draft,
  setDraft,
  attached,
  onAttach,
  onRemoveAttachment,
  attachmentDisabledReason = '',
  disabled = false,
  sendDisabled = false,
  steeringActive = false,
  busyIntent = 'queue_next',
  onIntentChange,
  showIntent = false,
  canSteer = false,
  canAskSide = false,
  onSend,
  onCancel,
  onResumeQueue,
  resumeQueueDisabled = false,
  placeholder,
  onKeyDown,
  conversationTurns = [],
  selectedAgentId = '',
  resourceAgentId = selectedAgentId,
  sessionId = '',
  assistantName = 'Assistant',
  operatorName = 'You',
  agentNames = new Map(),
}: ChatComposerProps) {
  const [composing, setComposing] = useState(false);
  const sendLabel = showIntent ? intentLabels[busyIntent] : 'Send';
  const canSend =
    Boolean(composerHasContent(draft) || attached.length) &&
    !disabled &&
    !composing &&
    !sendDisabled &&
    !(attachmentDisabledReason && attached.length);
  const [legacyProject, setLegacyProject] = useState<ProjectOption | null>(null);
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState('');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const emojiArea = useRef<HTMLDivElement>(null);
  const ownInputRef = useRef<ComposerInputHandle>(null);
  const messageInput = inputRef ?? ownInputRef;
  useEffect(() => {
    if (!emojiOpen) return;
    const outside = (event: PointerEvent) => {
      if (!emojiArea.current?.contains(event.target as Node)) setEmojiOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [emojiOpen]);
  const chooseEmoji = (emoji: string) => {
    messageInput.current?.insertText(emoji);
    setEmojiOpen(false);
  };
  const rememberSelection = () => messageInput.current?.rememberSelection();
  const closeEmojiOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setEmojiOpen(false);
    messageInput.current?.focus();
  };
  const query = commandsEnabled ? commandQuery(draft.trim()) : null;
  const commandMatches =
    query === null ? [] : CHAT_COMMANDS.filter((command) => command.name.startsWith(query));
  const projectQuery = projectContextEnabled ? projectContextQuery(draft) : null;
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  useEffect(() => {
    if (!projectContextEnabled || onProjectChange || !selectedAgentId || !sessionId) return;
    void api<{ ok: boolean; project?: ProjectOption | null }>(
      `/api/task-board/conversation-project?agentId=${encodeURIComponent(resourceAgentId)}&sessionId=${encodeURIComponent(sessionId)}`,
    )
      .then((result) => setLegacyProject(result.project ?? null))
      .catch(() => setLegacyProject(null));
  }, [onProjectChange, projectContextEnabled, resourceAgentId, selectedAgentId, sessionId]);
  const projectContext = onProjectChange
    ? projects.find(({ id }) => id === activeProjectId)
    : legacyProject;
  useEffect(() => {
    if (projectQuery === null) return;
    void api<{ projects: ProjectOption[] }>('/api/task-board/projects')
      .then((result) => setProjects(result.projects))
      .catch(() => setProjects([]));
  }, [projectQuery]);
  const visibleProjects =
    projectQuery === null
      ? []
      : projects.filter(
          (project) =>
            !projectQuery || project.name.toLowerCase().includes(projectQuery.toLowerCase()),
        );
  const [activeOption, setActiveOption] = useState(0);
  const [dismissedMenu, setDismissedMenu] = useState(false);
  useEffect(() => {
    setActiveOption(0);
    setDismissedMenu(false);
  }, [draft]);
  const menuCount = projectQuery !== null ? visibleProjects.length + 1 : commandMatches.length;
  const menuOpen = !dismissedMenu && menuCount > 0;
  const menuKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!menuOpen) return false;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      setActiveOption((index) =>
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? menuCount - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + menuCount) % menuCount,
      );
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissedMenu(true);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (projectQuery === null && draft === '/context') return false;
      event.preventDefault();
      if (projectQuery !== null)
        void chooseProject(activeOption === 0 ? null : visibleProjects[activeOption - 1]);
      else chooseCommand(commandMatches[activeOption].name);
      return true;
    }
    return false;
  };
  const chooseCommand = (name: string) => setDraft(`/${name}${name === 'context' ? ' ' : ''}`);
  const submit = () => {
    if (!canSend) return;
    if (projectQuery !== null) {
      if (projectQuery.trim().toLowerCase() === 'clear') void chooseProject(null);
      return;
    }
    onSend();
  };
  const chooseProject = async (project: ProjectOption | null) => {
    if ((!onProjectChange && (!selectedAgentId || !sessionId)) || projectBusy) return;
    setProjectBusy(true);
    setProjectError('');
    try {
      if (onProjectChange) await onProjectChange(project?.id ?? null);
      else {
        const path = `/api/task-board/conversation-project?agentId=${encodeURIComponent(resourceAgentId)}&sessionId=${encodeURIComponent(sessionId)}`;
        if (project)
          await api(path, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentId: resourceAgentId, sessionId, projectId: project.id }),
          });
        else await api(path, { method: 'DELETE' });
        setLegacyProject(project);
      }
      setDraft('');
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : 'Could not update project context.');
    } finally {
      setProjectBusy(false);
    }
  };
  const pasteImages = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith('image/'),
    );
    if (files.length) {
      event.preventDefault();
      if (!attachmentDisabledReason) onAttach(files);
    }
  };
  const chooseFiles = (event: ChangeEvent<HTMLInputElement>) => {
    if (!attachmentDisabledReason) onAttach(Array.from(event.target.files ?? []));
    event.target.value = '';
  };
  const dropFiles = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!attachmentDisabledReason) onAttach(Array.from(event.dataTransfer.files));
  };
  const mods = useModDirectory();
  const copyConversation = async () => {
    const transcript = formatConversationCopy(conversationTurns, {
      assistantName,
      operatorName,
      agentNames,
      mods,
    });
    if (!transcript) return;
    const didCopy = await copyMarkdown(transcript);
    setCopyState(didCopy ? 'copied' : 'failed');
    window.setTimeout(() => setCopyState('idle'), 1800);
  };

  return (
    <div
      className="composer-wrap"
      onDragOver={(event) => event.preventDefault()}
      onDrop={dropFiles}
    >
      {reply && (
        <div className="composer-reply">
          <ChatReplyQuote reference={reply} />
          {replyBlockedReason && (
            <span className="chat-reply-status" role="status">
              {replyBlockedReason}
            </span>
          )}
          <button
            type="button"
            className="copy-message"
            aria-label="Remove reply"
            title="Remove reply"
            onClick={() => {
              onDismissReply?.();
              messageInput.current?.focus();
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
      )}
      {attached.length > 0 && (
        <div
          className="attachment-list"
          aria-label={`${attached.length} attachment${attached.length === 1 ? '' : 's'}`}
        >
          {attached.map((file, index) => (
            <button
              className="attachment"
              key={`${file.name}-${index}`}
              onClick={() => onRemoveAttachment(index)}
              aria-label={`Remove ${file.name}`}
              title={file.type.startsWith('image/') ? undefined : file.name}
            >
              {file.type.startsWith('image/') ? (
                <img className="attachment-preview" src={file.content} alt="" />
              ) : null}
              <span className="attachment-meta">
                {file.type.startsWith('image/') ? null : (
                  <span className="attachment-name">{file.name}</span>
                )}
                <span aria-hidden="true">×</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {attachmentDisabledReason && attached.length > 0 && (
        <p className="error" role="alert">
          {attachmentDisabledReason} Remove attachments to send.
        </p>
      )}
      {menuOpen && projectQuery === null && commandMatches.length > 0 && (
        <div
          className="chat-command-menu"
          id="composer-options"
          role="listbox"
          aria-label="Chat commands"
        >
          {commandMatches.map((command, index) => (
            <button
              key={command.name}
              type="button"
              role="option"
              id={`composer-option-${index}`}
              aria-selected={activeOption === index}
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseCommand(command.name)}
            >
              <strong>{command.usage}</strong>
              <span>{command.description}</span>
            </button>
          ))}
        </div>
      )}
      {menuOpen && projectQuery !== null && (
        <div
          className="chat-command-menu"
          id="composer-options"
          role="listbox"
          aria-label="Projects"
        >
          {projectContext && (
            <p className="chat-project-context" role="status">
              Active project: <strong>{projectContext.name}</strong>
            </p>
          )}
          <button
            type="button"
            role="option"
            id="composer-option-0"
            aria-selected={activeOption === 0}
            tabIndex={-1}
            disabled={projectBusy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void chooseProject(null)}
          >
            <strong>{projectBusy ? 'Updating…' : 'Clear active project'}</strong>
            <span>Remove project context from this conversation.</span>
          </button>
          {visibleProjects.map((project, index) => (
            <button
              key={project.id}
              type="button"
              role="option"
              id={`composer-option-${index + 1}`}
              aria-selected={activeOption === index + 1}
              tabIndex={-1}
              disabled={projectBusy}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void chooseProject(project)}
            >
              <strong>{project.name}</strong>
              <span>{project.description || 'TaskBoard project'}</span>
            </button>
          ))}
          {projectError && (
            <p className="error" role="alert">
              {projectError}
            </p>
          )}
        </div>
      )}
      <div className="composer">
        <ComposerInput
          scopeKey={`${selectedAgentId}:${sessionId}`}
          ref={messageInput}
          value={draft}
          onChange={setDraft}
          onCompositionChange={setComposing}
          onPaste={pasteImages}
          onSend={submit}
          onKeyDown={(event) => {
            if (menuKey(event)) return;
            onKeyDown?.(event);
            if (event.defaultPrevented) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          menuOpen={menuOpen}
          activeOption={activeOption}
        />
        <div className="compose-footer">
          {onResumeQueue && (
            <div className="chat-queue-status">
              <span role="status">Queue paused</span>
              <button
                type="button"
                disabled={resumeQueueDisabled}
                onClick={() => {
                  messageInput.current?.focus();
                  onResumeQueue();
                }}
              >
                Resume queue
              </button>
            </div>
          )}
          <div className="compose-actions">
            {onChatSettings && (
              <button
                type="button"
                className="emoji-trigger chat-settings-trigger"
                aria-label="Chat Settings"
                title="Chat Settings"
                aria-expanded={chatSettingsOpen ?? false}
                aria-controls="conversation-settings-rail"
                onClick={onChatSettings}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M10 3h4l.6 2.5 2 .9L19 5.1l2 3.4-1.8 1.8v2.4l1.8 1.8-2 3.4-2.4-.8-2 .9-.6 2.5h-4l-.6-2.5-2-.9-2.4.8-2-3.4 1.8-1.8v-2.4L3 8.5l2-3.4 2.4 1.3 2-.9z" />
                </svg>
              </button>
            )}
            <button
              className="copy-conversation"
              onClick={() => void copyConversation()}
              disabled={!conversationTurns.some((turn) => textFromChatValue(turn.content).trim())}
              aria-label={copyState === 'copied' ? 'Conversation copied' : 'Copy conversation'}
              title={
                copyState === 'copied'
                  ? 'Conversation copied'
                  : copyState === 'failed'
                    ? 'Copy failed'
                    : 'Copy conversation'
              }
            >
              {copyState === 'copied' ? '✓' : '⧉'}
            </button>
            <div className="emoji-control" ref={emojiArea} onKeyDown={closeEmojiOnEscape}>
              <button
                className="emoji-trigger"
                type="button"
                aria-label="Insert emoji"
                aria-expanded={emojiOpen}
                aria-controls="chat-emoji-picker"
                title="Insert emoji"
                onClick={() => {
                  rememberSelection();
                  setEmojiOpen((open) => !open);
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8 14.5a5 5 0 0 0 8 0" />
                  <path d="M8.5 9h.01M15.5 9h.01" strokeWidth="2.5" />
                </svg>
              </button>
              {emojiOpen && (
                <div id="chat-emoji-picker">
                  <Suspense
                    fallback={
                      <div className="emoji-picker-loading" role="status">
                        Loading emoji…
                      </div>
                    }
                  >
                    <EmojiPicker onChoose={chooseEmoji} />
                  </Suspense>
                </div>
              )}
            </div>
            {!attachmentDisabledReason && (
              <label
                className="attach"
                aria-label="Attach image or document"
                title="Attach image or document"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m20.5 11.5-8.7 8.7a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8l8.2-8.2" />
                </svg>
                <input
                  id="chat-attachments"
                  name="attachments"
                  type="file"
                  multiple
                  onChange={chooseFiles}
                />
              </label>
            )}
            {showIntent && (
              <select
                className="chat-intent"
                aria-label="Delivery intent"
                value={busyIntent}
                onChange={(event) => onIntentChange?.(event.target.value as BusyIntent)}
                disabled={disabled}
              >
                <option value="queue_next">Queue next</option>
                <option value="steer" disabled={!canSteer}>
                  Steer
                </option>
                <option value="side_question" disabled={!canAskSide}>
                  Side question
                </option>
              </select>
            )}
            {steeringActive && onCancel && (
              <button
                className="send stop"
                onClick={onCancel}
                aria-label="Stop response"
                title="Stop response"
              >
                ■
              </button>
            )}
            {disabled && onCancel ? (
              <button
                className="send stop"
                onClick={onCancel}
                aria-label="Stop response"
                title="Stop response"
              >
                ■
              </button>
            ) : (
              <button
                className="send send-labelled"
                onMouseDown={(event) => event.preventDefault()}
                onClick={submit}
                disabled={!canSend}
                aria-label={showIntent ? sendLabel : 'Send message'}
                title={
                  busyIntent === 'steer' && showIntent
                    ? 'Steer at the next model boundary'
                    : sendLabel
                }
              >
                <span>{sendLabel}</span>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m3 3 18 9-18 9 4-9-4-9Z" />
                  <path d="M7 12h14" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function conversationSpeaker(
  turn: SessionTurn,
  assistantName: string,
  operatorName: string,
  agentNames: ReadonlyMap<string, string>,
  mods: ReturnType<typeof useModDirectory>,
) {
  const role = (turn.role ?? '').toLowerCase();
  if (['user', 'operator', 'human'].includes(role)) {
    const mod = modSpeaker(turn.metadata, mods);
    if (mod) return mod.name;
    if (turn.metadata?.source === 'workflow-event')
      return `GitHub · ${turn.metadata.completionEvent?.workflow?.trim() || 'workflow event'}`;
    const parentId = turn.metadata?.parentAgentId;
    return parentId
      ? agentNames.get(parentId) || parentId
      : turn.metadata?.kind === 'subagent-delegated-task'
        ? 'Parent agent'
        : operatorName || 'You';
  }
  const senderId = turn.metadata?.fromAgentId;
  return (
    turn.metadata?.fromAgentName ||
    (senderId ? agentNames.get(senderId) || senderId : '') ||
    assistantName ||
    'Assistant'
  );
}

export function formatConversationCopy(
  turns: SessionTurn[],
  {
    assistantName = 'Assistant',
    operatorName = 'You',
    agentNames = new Map(),
    mods = [],
  }: {
    mods?: ReturnType<typeof useModDirectory>;
    assistantName?: string;
    operatorName?: string;
    agentNames?: ReadonlyMap<string, string>;
  } = {},
) {
  return turns
    .filter((turn) => textFromChatValue(turn.content).trim())
    .map(
      (turn) =>
        `${conversationSpeaker(turn, assistantName, operatorName, agentNames, mods)} — ${formatTimestamp(turn.ts)}\n${textFromChatValue(turn.content)}`,
    )
    .join('\n\n');
}

function formatTimestamp(value?: string) {
  if (!value) return 'Now';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Now'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
async function copyMarkdown(text: string) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  return copied;
}
