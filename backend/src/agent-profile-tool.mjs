import { withChangeActor } from './change-actor.mjs';
import { createHash } from 'node:crypto';

export const readToolsProfile = 'agent_read_tools_profile';
export const editToolsProfile = 'agent_update_tools_profile';
export const replaceToolsProfile = 'agent_replace_tools_profile';
export const toolsProfileWrites = [editToolsProfile, replaceToolsProfile];
export const toolsProfileTools = [readToolsProfile, ...toolsProfileWrites];
const revisionPattern = '^[a-f0-9]{64}:[a-f0-9]{64}$';
const revisionRegex = new RegExp(revisionPattern);
const excerptChars = 4000;
const digest = value => createHash('sha256').update(value, 'utf16le').digest('hex');
const nonblank = { type: 'string', minLength: 1, pattern: '\\S' };
const revision = { type: 'string', pattern: revisionPattern };

export function toolsProfileSchemas() {
  const schema = (name, description, properties) => ({
    type: 'function', function: { name, description, parameters: {
      type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
    } },
  });
  return [
    schema(readToolsProfile, 'Read your own TOOLS.md and its revision. Use offset 0 for the first excerpt and nextOffset for more. Offsets are in UTF-16 code units.', {
      offset: { type: 'integer', minimum: 0 },
    }),
    schema(editToolsProfile, 'Edit one unique exact excerpt in your own TOOLS.md. Include enough nearby text that the old excerpt is unique before the edit and the new excerpt is unique afterward. For an insertion or deletion, keep some surrounding text in both excerpts. Supply the revision from agent_read_tools_profile. An identical applied edit is a no-op. This is for verified environment notes, not credentials or task transcripts.', {
      expectedRevision: revision, oldText: nonblank, newText: nonblank,
    }),
    schema(replaceToolsProfile, 'Explicitly replace your entire own TOOLS.md with complete nonblank Markdown at the revision returned by agent_read_tools_profile. Use only for deliberate full replacement; use agent_update_tools_profile for a targeted edit. This is for verified environment notes, not credentials or task transcripts.', {
      expectedRevision: revision, content: nonblank,
    }),
  ];
}

export function toolsProfileArgumentError(tool, args = {}) {
  if (tool === readToolsProfile) return Number.isSafeInteger(args.offset) && args.offset >= 0 ? null : 'profile_offset_invalid';
  if (tool === editToolsProfile && (typeof args.oldText !== 'string' || !args.oldText.trim() || typeof args.newText !== 'string' || !args.newText.trim())) return 'profile_edit_excerpts_required';
  if (tool === replaceToolsProfile && (typeof args.content !== 'string' || !args.content.trim())) return 'content_required';
  if (toolsProfileWrites.includes(tool) && (typeof args.expectedRevision !== 'string' || !revisionRegex.test(args.expectedRevision))) return 'profile_revision_required';
  return null;
}

function profileRevision({ markdown = '', rowVersion = null }) {
  // Content proves an exact retry; the row version also detects a change
  // followed by a restore to the same text.
  return `${digest(markdown)}:${digest(String(rowVersion ?? 'missing'))}`;
}

function uniqueExcerpt(source, excerpt) {
  const start = source.indexOf(excerpt);
  if (start < 0) return -1;
  return source.indexOf(excerpt, start + 1) < 0 ? start : -2;
}

function substituted(source, offset, from, to) {
  return source.slice(0, offset) + to + source.slice(offset + from.length);
}

function nextMarkdown(tool, args, doc) {
  const current = doc.markdown ?? '';
  if (tool === replaceToolsProfile) {
    if (args.content === current) return current;
    if (args.expectedRevision !== profileRevision(doc)) throw new Error('profile_revision_conflict');
    return args.content;
  }
  const { expectedRevision, oldText, newText } = args;
  if (expectedRevision !== profileRevision(doc)) {
    // A retried edit is a no-op only if reversing that exact substitution
    // reconstructs the revision's original content, not merely if newText exists.
    const position = uniqueExcerpt(current, newText);
    if (position >= 0 && digest(substituted(current, position, newText, oldText)) === expectedRevision.split(':')[0]) return current;
    throw new Error('profile_revision_conflict');
  }
  const position = uniqueExcerpt(current, oldText);
  if (position < 0) throw new Error(position === -2 ? 'profile_excerpt_ambiguous' : 'profile_excerpt_not_found');
  if (oldText === newText) return current;
  if (oldText.trim() === current.trim() && !newText.includes(oldText)) throw new Error('profile_full_replacement_required');
  const next = substituted(current, position, oldText, newText);
  if (uniqueExcerpt(next, newText) !== position) throw new Error('profile_replacement_excerpt_ambiguous');
  return next;
}

export async function executeToolsProfile({ tool, args = {}, agentId, store } = {}) {
  const fail = (error, warning) => ({ tool, ok: false, error, ...(warning ? { warnings: [warning] } : {}) });
  if (!agentId) return fail('agent_profile_update_agent_required');
  const inputError = toolsProfileArgumentError(tool, args);
  if (inputError) return fail(inputError);
  try {
    if (tool === readToolsProfile) {
      if (!store?.readOwnTools) return fail('agent_profile_store_required');
      const doc = await store.readOwnTools(agentId);
      const { markdown, updatedAt } = doc;
      const splitsPair = offset => /[\uD800-\uDBFF]/.test(markdown.charAt(offset - 1))
        && /[\uDC00-\uDFFF]/.test(markdown.charAt(offset));
      if (args.offset > markdown.length || splitsPair(args.offset)) return fail('profile_offset_invalid');
      let end = Math.min(markdown.length, args.offset + excerptChars);
      if (splitsPair(end)) end--;
      const content = markdown.slice(args.offset, end);
      return { tool, ok: true, status: 'read', content, document: { kind: 'TOOLS', chars: markdown.length,
        updatedAt, revision: profileRevision(doc), offset: args.offset, nextOffset: end < markdown.length ? end : null } };
    }
    if (!toolsProfileWrites.includes(tool)) return fail('agent_profile_tool_unknown');
    if (!store?.changeOwnTools) return fail('agent_profile_store_required');
    const doc = await withChangeActor({ type: 'agent', id: agentId }, () =>
      store.changeOwnTools(agentId, current => nextMarkdown(tool, args, current)));
    return { tool, ok: true, status: doc.changed ? 'updated' : 'already_current',
      document: { kind: 'TOOLS', chars: doc.markdown.length, updatedAt: doc.updatedAt, revision: profileRevision(doc) } };
  } catch (error) {
    const code = String(error?.message || error);
    return fail(code, code === 'profile_revision_conflict' ? 'No profile change was made. Read the current TOOLS.md before retrying a different edit.' : null);
  }
}
