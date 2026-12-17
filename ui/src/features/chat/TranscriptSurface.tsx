import { Fragment, type ComponentProps, type Key, type ReactNode } from 'react';
import { ChatMessage } from './ChatMessage';
import { JumpToLatest } from './JumpToLatest';
import { useTranscriptScroll } from './useTranscriptScroll';

export type TranscriptRow =
  | { key: Key; message: Omit<ComponentProps<typeof ChatMessage>, 'onReply'> }
  | { key: Key; content: ReactNode };

type TranscriptSurfaceProps = {
  onReply?: ComponentProps<typeof ChatMessage>['onReply'];
  scroll: Parameters<typeof useTranscriptScroll>[0];
  busy: boolean;
  hasOlder?: boolean;
  isLoadingOlder?: boolean;
  beforeRows?: ReactNode;
  rows: readonly (TranscriptRow | false)[];
  afterRows?: ReactNode;
};

export function TranscriptSurface({
  onReply,
  scroll,
  busy,
  hasOlder,
  isLoadingOlder,
  beforeRows,
  rows,
  afterRows,
}: TranscriptSurfaceProps) {
  const { messagesRef, showJumpToLatest, updateScrollIntent, loadOlder, jumpToLatest } =
    useTranscriptScroll(scroll);

  // Live activity may arrive before the first saved message in either mode.
  const empty = !busy && !scroll.isLoading && !scroll.isSending && !hasOlder && !rows.some(Boolean);

  return (
    <div className="chat-transcript">
      <div
        className={`chat-messages${empty ? ' new-session-view' : ''}`}
        data-follow-latest={!showJumpToLatest}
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
                className="secondary"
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
