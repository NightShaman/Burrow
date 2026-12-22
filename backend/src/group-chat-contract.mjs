export const GROUP_CHAT_TOOLS = Object.freeze(['group_chats_list', 'group_chats_create', 'group_chats_add_participants', 'group_chats_read', 'group_chats_send', 'group_chats_ack']);
const reason = { type: 'string' };
const channelId = { type: 'string', minLength: 1, description: 'Exact persistent room ID returned by group_chats_list/create. A room ID is not a private session ID.' };
export function groupChatToolSchemas() {
  return [
    { type: 'function', function: { name: 'group_chats_list',
      description: 'List persistent shared group rooms you belong to. This does not read private conversations or wake anyone. Follow nextCursor for more rooms.',
      parameters: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string' }, reason } } } },
    { type: 'function', function: { name: 'group_chats_create',
      description: 'Create a persistent shared group room with registered enabled agents. You are included automatically. Reuse an existing room when continuing a conversation. Creating a room does not wake its members; use group_chats_send to start talking. The operator can see the room and its transcript.',
      parameters: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' }, participantAgentIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Canonical agent IDs or unique display names. Discover IDs with agents_list if needed.' }, reason }, required: ['participantAgentIds'] } } },
    { type: 'function', function: { name: 'group_chats_add_participants',
      description: 'Add registered enabled agents to an existing room you belong to. Existing participants are kept; duplicate adds are harmless. This does not post a message or wake anyone.',
      parameters: { type: 'object', additionalProperties: false, properties: { channelId, participantAgentIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Canonical agent IDs or unique display names, as for room creation.' }, reason }, required: ['channelId', 'participantAgentIds'] } } },
    { type: 'function', function: { name: 'group_chats_read',
      description: 'Read attributed shared history in a room you belong to, including replies after your previous turn. olderCursor pages further back. History remains in the room, separate from private chats.',
      parameters: { type: 'object', additionalProperties: false, properties: { channelId, limit: { type: 'integer', minimum: 1, maximum: 500 }, before: { type: 'string', description: 'olderCursor from the previous page.' }, reason }, required: ['channelId'] } } },
    { type: 'function', function: { name: 'group_chats_ack',
      description: 'Mark one or more group-steer entry IDs handled by this turn. Suppresses only your separate follow-up turns on success. Does not post a reply. Do not acknowledge merely seen or outstanding requests.',
      parameters: { type: 'object', additionalProperties: false, properties: { entryIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }, reason }, required: ['entryIds'] } } },
    { type: 'function', function: { name: 'group_chats_send',
      description: 'Post an attributed message to a persistent room you belong to. By default wake all other members, or name recipientAgentIds. Returns admission, NOT answers. Busy recipients can handle posts in their active room turn; others run independently. No nested A2A waits. Your turn can finish without waiting; use finish_group_reply when offered after a same-room send if you have nothing more to add. wake:false posts a non-interrupting FYI. A final room answer is visible but does not wake members automatically; use a distinct explicit send to continue. Do not duplicate a message in both a send and your final answer.',
      parameters: { type: 'object', additionalProperties: false, properties: { channelId, content: { type: 'string', minLength: 1 }, recipientAgentIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Optional room members to wake (excluding yourself); omission addresses everyone else.' }, wake: { type: 'boolean', description: 'Default true. False posts without starting any recipient turns.' }, reason }, required: ['channelId', 'content'] } } },
  ];
}
export function validateGroupChatArguments(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('group_chat_arguments_invalid');
  const schema = groupChatToolSchemas().find(item => item.function.name === tool)?.function.parameters;
  if (!schema || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) throw new Error('group_chat_arguments_invalid');
  if (['group_chats_read', 'group_chats_send', 'group_chats_add_participants'].includes(tool) && (typeof args.channelId !== 'string' || !args.channelId.trim())) throw new Error('channelId_required');
  if (tool === 'group_chats_ack' && (!Array.isArray(args.entryIds) || !args.entryIds.length || args.entryIds.some(id => typeof id !== 'string' || !id.trim()))) throw new Error('entryIds_invalid');
  if (tool === 'group_chats_send' && (typeof args.content !== 'string' || !args.content.trim())) throw new Error('content_required');
  for (const field of ['participantAgentIds', 'recipientAgentIds']) {
    if (args[field] !== undefined && (!Array.isArray(args[field]) || !args[field].length || args[field].some(id => typeof id !== 'string' || !id.trim()))) throw new Error(`${field}_invalid`);
  }
  if (['group_chats_create', 'group_chats_add_participants'].includes(tool) && !args.participantAgentIds) throw new Error('participantAgentIds_required');
  if (args.name !== undefined && typeof args.name !== 'string') throw new Error('name_invalid');
  if (args.wake !== undefined && typeof args.wake !== 'boolean') throw new Error('wake_invalid');
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > (tool === 'group_chats_read' ? 500 : 100))) throw new Error('limit_invalid');
  if (args.before !== undefined && (typeof args.before !== 'string' || !/^[1-9][0-9]*$/.test(args.before))) throw new Error('before_invalid');
}
