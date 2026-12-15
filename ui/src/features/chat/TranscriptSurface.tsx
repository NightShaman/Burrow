import { Fragment, type ComponentProps, type Key, type ReactNode } from 'react';
import { ChatMessage } from './ChatMessage';
import { JumpToLatest } from './JumpToLatest';
import type { useTranscriptScroll } from './useTranscriptScroll';

export type TranscriptRow =
  | { key: Key; message: Omit<ComponentProps<typeof ChatMessage>, 'onReply'> }
  | { key: Key; content: ReactNode };

type TranscriptSurfaceProps = {
  onReply?: ComponentProps<typeof ChatMessage>['onReply'];
  mode: 'direct' | 'group';
  scroll: ReturnType<typeof useTranscriptScroll>;
  busy: boolean;
  hasOlder?: boolean;
  isLoadingOlder?: boolean;
  empty?: boolean;
  beforeRows?: ReactNode;
  rows: readonly (TranscriptRow | false)[];
  afterRows?: ReactNode;
};

export function TranscriptSurface({
  mode,
  onReply,
  scroll,
  busy,
  hasOlder,
  isLoadingOlder,
  empty,
  beforeRows,
  rows,
  afterRows,
}: TranscriptSurfaceProps) {
  const { messagesRef, showJumpToLatest, updateScrollIntent, loadOlder, jumpToLatest } = scroll;
  const direct = mode === 'direct';

  return (
    <div className={direct ? 'chat-transcript' : 'group-message-viewport'}>
      <div
        className={direct ? `chat-messages${empty ? ' new-session-view' : ''}` : 'group-messages'}
        data-follow-latest={direct ? !showJumpToLatest : undefined}
        ref={messagesRef}
        onScroll={updateScrollIntent}
        aria-busy={busy}
      >
        {empty ? (
          <div className="new-session-empty">
            <img src="/burrow-logo.png" alt="Burrow" />
          </div>
        ) : (
          <>
            {hasOlder && (
              <button
                type="button"
                className={direct ? 'secondary' : undefined}
                disabled={isLoadingOlder}
                onClick={loadOlder}
              >
                {isLoadingOlder ? 'Loading older messages…' : 'Load older messages'}
              </button>
            )}
            {beforeRows}
            {rows.map(
              (row) =>
                row &&
                ('message' in row ? (
                  <ChatMessage
                    key={row.key}
                    {...row.message}
                    onReply={row.message.replyTarget ? onReply : undefined}
                  />
                ) : (
                  <Fragment key={row.key}>{row.content}</Fragment>
                )),
            )}
          </>
        )}
        {afterRows}
      </div>
      {showJumpToLatest && <JumpToLatest onClick={jumpToLatest} />}
    </div>
  );
}
