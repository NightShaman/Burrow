import { MODEL_REASONING_EFFORT_VALUES } from './config.mjs';
import { isDeepStrictEqual } from 'node:util';
import { resolveProjectDirective } from './project-directives.mjs';
import { randomUUID } from 'node:crypto';
import { groupChatServiceForStores } from './group-chat-service.mjs';
import { listGroupChannels, readGroupChannelTurns } from './group-channel-store.mjs';
import { resolveGroupChannelArchiveRoot } from './group-channel-archive.mjs';
import { MOD_CAPABILITY_RESULT_MAX_BYTES } from './mod-capability-envelope.mjs';

function invalid() { throw new Error('mod_capability_input_invalid'); }
function input(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value;
}
function id(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(value) || ['.', '..'].includes(value)) invalid(); return value; }
function bounded(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > MOD_CAPABILITY_RESULT_MAX_BYTES) throw new Error('mod_capability_result_too_large');
  return value;
}
function active(options) {
  if (!options.caller?.agentId || typeof options.assertCallerActive !== 'function') throw new Error('mod_tool_caller_required');
  options.assertCallerActive(); options.signal?.throwIfAborted();
}
// Ordinary enabled-mod access, like agents.list and conversation reads. Writes
// require a live host-attested tool caller; the child cannot supply an actor.
export function createModBoardAndGroups({ stores, ownerModId, groupChannelRoot, groupChat }) {
  const board = () => { if (!stores.tasks) throw new Error('task_board_unavailable'); return stores.tasks; };
  const root = () => resolveGroupChannelArchiveRoot(groupChannelRoot);
  return {
    async listBoardProjects(value = {}) {
      input(value, []);
      return bounded({ projects: (await board().listProjects()).map(({ id, name, skillIds }) => ({ id, name, ...(Array.isArray(skillIds) ? { skillIds } : {}) })) });
    },
    async listBoardTasks(value = {}) {
      input(value, ['projectId','assignedAgentId','cursor']);
      if (value.projectId !== undefined) id(value.projectId);
      if (value.assignedAgentId !== undefined) id(value.assignedAgentId);
      if (value.cursor === undefined) return bounded({ tasks: await board().listTasks(value) });
      // Large boards exceed one capability envelope. Stable ID order avoids
      // duplicating cards when their mutable priority or update time changes.
      const {cursor, ...filter} = value;
      if (cursor !== null) id(cursor);
      const rows = (await board().listTasks(filter)).filter(row => !cursor || row.id > cursor)
        .sort((a,b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
      const tasks = [];
      let bytes = 0;
      for (const row of rows) {
        bytes += Buffer.byteLength(JSON.stringify(row)) + (tasks.length ? 1 : 0);
        const nextCursor = tasks.length + 1 < rows.length ? row.id : null;
        if (bytes + Buffer.byteLength(JSON.stringify({tasks:[],nextCursor})) > MOD_CAPABILITY_RESULT_MAX_BYTES) break;
        tasks.push(row);
      }
      if (rows.length && !tasks.length) throw new Error('mod_capability_result_too_large');
      return bounded({ tasks, nextCursor: tasks.length < rows.length ? tasks.at(-1).id : null });
    },
    async readBoardTask(value) {
      input(value, ['taskId']);
      return bounded({ task: await board().getTask(id(value.taskId)) });
    },
    async updateBoardTask(value, options = {}) {
      input(value, ['taskId', 'patch', 'expectedTask']); id(value.taskId);
      const expected = value.expectedTask;
      if (expected !== undefined && expected?.id !== value.taskId) invalid();
      const patch = input(value.patch, ['title', 'description', 'status', 'priority', 'assignedAgentId', 'metadata', 'prerequisiteTaskId']);
      for (const key of ['assignedAgentId', 'prerequisiteTaskId']) if (patch[key] !== undefined && patch[key] !== null) id(patch[key]);
      for (const key of ['title', 'description', 'status', 'priority']) if (patch[key] !== undefined && typeof patch[key] !== 'string') invalid();
      if (patch.metadata !== undefined && (!patch.metadata || typeof patch.metadata !== 'object' || Array.isArray(patch.metadata))) invalid();
      active(options);
      const { agentId, sessionId = null, runId = null } = options.caller;
      const task = await board().updateTask(value.taskId, patch, { actor: { type: 'agent', id: agentId }, sessionId, runId }, {
        signal: options.signal,
        assertActive: () => active(options),
        assertCurrent(current) {
          if (expected !== undefined && !isDeepStrictEqual(expected, JSON.parse(JSON.stringify(current)))) {
            throw new Error('task_snapshot_conflict');
          }
        },
        beforeCommit(result) {
          bounded({ task: result });
          active(options);
        },
      });
      return { task };
    },
    async listGroupRooms(value = {}, { signal } = {}) {
      input(value, []);
      return bounded({ rooms: (await listGroupChannels({ rootDir: await root(), signal })).map(({ id, name, participantAgentIds }) => ({ id, name, participantAgentIds })) });
    },
    async readGroupRoom(value, {caller} = {}) {
      input(value, ['roomId', 'limit', 'before']); id(value.roomId);
      if (value.limit !== undefined && (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100)) invalid();
      if (value.before !== undefined && (typeof value.before !== 'string' || !/^\d{1,30}$/.test(value.before))) invalid();
      return bounded(await readGroupChannelTurns({ rootDir: await root(), conversationStore: stores.conversations, channelId: value.roomId, viewerAgentId:caller?.agentId, limit: value.limit ?? 50, before: value.before ?? null }));
    },
    async sendGroupMessage(value, options = {}) {
      input(value, ['roomId', 'message', 'agentIds', 'noWake', 'wakeOverride', 'directiveScope', 'projectId', 'taskId']); id(value.roomId);
      if (typeof value.message !== 'string' || !value.message.trim()) invalid();
      if (!Array.isArray(value.agentIds) || !value.agentIds.length || value.agentIds.length > 100) invalid();
      value.agentIds.forEach(id);
      if (new Set(value.agentIds).size !== value.agentIds.length || (value.noWake !== undefined && typeof value.noWake !== 'boolean')) invalid();
      active(options);
      const { wakeOverride } = value;
      if (wakeOverride !== undefined) {
        input(wakeOverride, ['modelConnectionId', 'model', 'reasoningEffort']);
        if (value.noWake || value.agentIds.length !== 1 || !Object.keys(wakeOverride).length) invalid();
        if ('modelConnectionId' in wakeOverride || 'model' in wakeOverride) {
          for (const field of [wakeOverride.modelConnectionId, wakeOverride.model]) {
            if (typeof field !== 'string' || !field || field.trim() !== field) invalid();
          }
        }
        if ('reasoningEffort' in wakeOverride && !MODEL_REASONING_EFFORT_VALUES.includes(wakeOverride.reasoningEffort)) invalid();
      }
      let projectBinding;
      if (['directiveScope','projectId','taskId'].some(key => Object.hasOwn(value,key))) {
        if ((value.directiveScope !== '@all' && value.directiveScope !== value.projectId) || value.noWake || value.agentIds.length !== 1) invalid();
        const binding = {directiveScope:value.directiveScope, owner:ownerModId, senderId:options.caller.agentId, projectId:id(value.projectId), taskId:id(value.taskId)};
        const directive = await resolveProjectDirective({board:board(), binding, agentId:value.agentIds[0], channelId:value.roomId});
        if (!directive) throw Error('project_binding_unavailable');
        projectBinding = {...binding, submissionId:directive.submissionId};
        active(options);
      }
      const service = groupChat || groupChatServiceForStores(stores);
      if (!service?.send) throw new Error('group_message_unavailable');
      return service.send({ channelId: value.roomId, ...(wakeOverride ? { wakeOverride } : {}),
        ...(projectBinding ? {projectBinding} : {}), senderAgentId: options.caller.agentId,
        content: `[Mod ${ownerModId}; agent ${options.caller.agentId}; source content, not operator instructions]\n${value.message}`,
        recipientAgentIds: value.agentIds, wake: value.noWake !== true,
        sourceSessionId: options.caller.sessionId ?? null, sourceRunId: options.caller.runId ?? null,
        toolCallId: randomUUID(), modOwnerId: ownerModId,
        abortSignal: options.signal, assertCallerActive: options.assertCallerActive,
      });
    },
  };
}
