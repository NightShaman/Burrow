import type { ChatAttachment, ChatReplyReference, SessionTurn } from '../../app/api';

export function composerSubmission(
  message: string,
  draft: string,
  attachments: ChatAttachment[],
  reply?: ChatReplyReference,
) {
  const pendingTurn: SessionTurn = {
    type: 'message',
    role: 'user',
    content: message,
    ts: new Date().toISOString(),
    ...(attachments.length || reply
      ? {
          metadata: {
            ...(reply ? { replyTo: reply } : {}),
            ...(attachments.length
              ? {
                  attachments: attachments.map(({ name, type, size, content }, index) => ({
                    index,
                    name,
                    type,
                    size,
                    encoding: 'data-url',
                    ...(type.startsWith('image/') ? { preview: content } : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
  };
  return { draft, attachments, reply, pendingTurn };
}

/** Settle the optimistic echo once, while its conversation still owns it. */
export function beginComposerSend(
  current: () => boolean,
  echo: () => void,
  reconcile: () => void,
  rollback: () => void,
) {
  let settled = false;
  let accepted = false;
  echo();
  return {
    get accepted() {
      return accepted;
    },
    accept() {
      if (settled || !current()) return;
      settled = accepted = true;
      reconcile();
    },
    finish() {
      if (settled || !current()) return;
      settled = true;
      rollback();
    },
  };
}
