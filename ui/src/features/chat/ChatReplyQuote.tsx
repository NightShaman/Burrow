import type { ChatReplyReference } from '../../app/api';

export function ChatReplyQuote({ reference }: { reference: ChatReplyReference }) {
  return (
    <div className="chat-reply-quote" title={reference.excerpt || undefined}>
      <strong>
        {reference.authorLabel ? `Replying to ${reference.authorLabel}` : 'Replying to a message'}
      </strong>
      {reference.excerpt && <span>{reference.excerpt}</span>}
    </div>
  );
}
