import type { ChatAttachment, ChatReplyReference } from '../../app/api';

type GroupDraft = {
  generation?: string;
  message: string;
  attached: ChatAttachment[];
  reply?: ChatReplyReference;
};

// App keys the page by room. Keep staged files in memory across those remounts;
// file contents are never serialized into browser storage.
export const groupDrafts = new Map<string, GroupDraft>();
