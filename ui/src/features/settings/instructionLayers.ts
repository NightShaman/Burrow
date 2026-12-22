import { apiLocal } from '../../app/api';
import { isActiveMod, isModOwnedPath } from '../../app/modPanels';
import { historyPath, type Change, type ChangeSummary } from './RevisionDiff';

const kinds = ['SOUL', 'RULES', 'ORIENTATION', 'AGENT_RULES', 'TOOLS'] as const;
type Kind = (typeof kinds)[number] | 'SKILL';
export type Layer = {
  kind: Kind;
  scope: string;
  revision: string | null;
  text: string | null;
  missing: string | null;
};
export type InstructionSnapshot = {
  format: 'burrow-instructions-v1';
  agentId: string;
  capturedAt: string;
  layers: Layer[];
};
type Skill = { id: string; content: string; version: string };
type Doc = { kind: string; markdown: string; updatedAt: string };
type Recipient = {
  id: string;
  version: string;
  status: string;
  active?: boolean;
  ui?: { settingsUrl?: string };
};
const get = <T>(path: string, signal: AbortSignal) =>
  apiLocal<T>(path, { signal, cache: 'no-store', redirect: 'error' });
const validId = (id: string) => !!id && !/[\s/\\]/.test(id) && id !== '.' && id !== '..';
export async function recipients(modId: string, settingsUrl: string, signal: AbortSignal) {
  const { mods } = await get<{ mods: Recipient[] }>('/api/mods', signal);
  const found = mods.find((m) => m.id === modId);
  const url = found?.ui?.settingsUrl;
  if (
    !found ||
    !isActiveMod(found) ||
    !isModOwnedPath(modId, url) ||
    settingsUrl !== url + (found.version ? '?v=' + encodeURIComponent(found.version) : '')
  )
    throw Error('Recipient unavailable');
  const { agents } = await get<{ agents: { id: string; name: string; enabled?: boolean }[] }>(
    '/api/agents',
    signal,
  );
  return agents
    .filter((a) => a.enabled !== false && validId(a.id))
    .map(({ id, name }) => ({ id, name }));
}
// Only revision metadata is listed. Never request identities, tool grants or run/session records.
export async function revisions(id: string, signal: AbortSignal) {
  if (!validId(id)) throw Error('Unknown agent');
  const rows: ChangeSummary[] = [];
  let cursor: string | null = null;
  do {
    const page: { changes: ChangeSummary[]; nextCursor: string | null } = await get(
      historyPath(id) + (cursor ? '?before=' + cursor : ''),
      signal,
    );
    for (const row of page.changes) {
      if ((row.agentId !== null && row.agentId !== id) || !/^\d+$/.test(row.id))
        throw Error('Invalid scope');
      if (
        row.kind === 'skill' ||
        ((row.kind === 'profile' || row.kind === 'global_profile') &&
          kinds.some((k) => k === row.key))
      )
        rows.push(row);
    }
    if (
      page.nextCursor !== null &&
      (!/^\d+$/.test(page.nextCursor) || (cursor && BigInt(page.nextCursor) >= BigInt(cursor)))
    )
      throw Error('Invalid cursor');
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}
// The initial migration inserted all baseline rows in one transaction. Earlier
// row IDs inside that transaction are not historical states of the agent.
export function cutoffs(rows: ChangeSummary[]) {
  let baseline = false;
  return rows.filter((r) => {
    if (r.actor?.type !== 'system' || r.actor.id !== 'baseline') return true;
    if (baseline) return false;
    baseline = true;
    return true;
  });
}
// Guard against common accidental credential pastes. Free-form prose still needs human review.
const sensitive =
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----|\b(?:sk-[\w-]{5,}|gh[pousr]_[\w-]{5,}|github_pat_[\w-]+|xox[baprs]-[\w-]+|AIza[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|\bbearer\s+[\w./+=~-]{4,}|(?:authorization|(?:api|access|private|secret)[ _-]?key|token|secret|password|passwd|cookie|session[ _-]?id)["']?\s*[:=]\s*\S|:\/\/[^/\s@]+@|<secret>|protected:\/\//i;
function layer(
  kind: Kind,
  scope: string,
  revision: string | null,
  value: unknown,
  reason = 'No recorded text',
): Layer {
  if (sensitive.test(scope) || sensitive.test(revision ?? '')) throw Error('Unsafe metadata');
  if (typeof value !== 'string' || sensitive.test(value))
    return {
      kind,
      scope,
      revision,
      text: null,
      missing: typeof value === 'string' ? 'Credential-like text excluded' : reason,
    };
  return { kind, scope, revision, text: value, missing: null };
}
export async function readLayers(
  id: string,
  cut: string,
  rows: ChangeSummary[],
  signal: AbortSignal,
) {
  if (!validId(id) || (cut && !cutoffs(rows).some((r) => r.id === cut)))
    throw Error('Selection unavailable');
  const local = 'agent:' + id,
    base = '/api/agents/' + encodeURIComponent(id);
  const latest = new Map<string, ChangeSummary>();
  const key = (kind: string, scope: string, name: string) => JSON.stringify([kind, scope, name]);
  for (const r of rows) {
    if (cut && BigInt(r.id) > BigInt(cut)) continue;
    const k = key(r.kind, r.agentId === null ? 'global' : local, r.key);
    if (!latest.has(k)) latest.set(k, r);
  }
  const details = new Map<string, Change>();
  // Bound concurrent reads without truncating assignments.
  const items = [...latest.entries()];
  for (let i = 0; i < items.length; i += 6)
    await Promise.all(
      items.slice(i, i + 6).map(async ([k, r]) => {
        const { change: c } = await get<{ change: Change }>(historyPath(id) + '/' + r.id, signal);
        if (
          c.id !== r.id ||
          c.key !== r.key ||
          c.kind !== r.kind ||
          c.agentId !== r.agentId ||
          (!cut && c.currentRevision !== c.id)
        )
          throw Error('Revision changed');
        details.set(k, c);
      }),
    );
  const current = cut
    ? null
    : await get<{
        documents: Doc[];
        globalProfile: { useGlobalRules: boolean; useGlobalOrientation: boolean };
      }>(base + '/profile-documents', signal);
  const enabled = (kind: 'RULES' | 'ORIENTATION') =>
    current
      ? current.globalProfile[kind === 'RULES' ? 'useGlobalRules' : 'useGlobalOrientation']
      : (details.get(key('global_profile', local, kind))?.after as { enabled?: boolean } | null)
          ?.enabled;
  const globals =
    current && (enabled('RULES') || enabled('ORIENTATION'))
      ? await get<{ documents: Doc[] }>('/api/settings/global-profile-documents', signal)
      : null;
  const result: Layer[] = [];
  function add(kind: Kind, scope: string, docs: Doc[] | undefined, flag?: string) {
    const revision = details.get(key('profile', scope, kind));
    const doc = docs?.find((d) => d.kind === kind);
    const text = cut ? revision?.after : doc?.markdown;
    if (!cut && revision && (text ?? null) !== revision.after) throw Error('Inconsistent document');
    const ref = revision?.id ?? doc?.updatedAt;
    result.push(
      layer(
        kind,
        scope,
        ref
          ? [cut ? 'as of ' + cut : 'current', 'profile ' + ref, flag].filter(Boolean).join(' · ')
          : cut
            ? 'as of ' + cut + ' · revision unavailable'
            : null,
        text,
      ),
    );
  }
  for (const kind of kinds) {
    if (kind === 'RULES' || kind === 'ORIENTATION') {
      const flag = enabled(kind);
      const rev = details.get(key('global_profile', local, kind));
      if (flag === true)
        add(kind, 'global', globals?.documents, rev ? 'enabled ' + rev.id : undefined);
      else if (flag === undefined)
        result.push(
          layer(kind, 'global', cut ? 'as of ' + cut : null, null, 'Global setting unknown'),
        );
    }
    add(kind, local, current?.documents);
  }
  const grant = new Map<string, string[]>();
  if (current) {
    const g = await get<{ assignedSkillIds: string[]; globalSkillIds: string[] }>(
      base + '/skills',
      signal,
    );
    grant.set(local, g.assignedSkillIds);
    grant.set('global', g.globalSkillIds);
  } else {
    for (const [k, r] of latest) {
      if (r.kind !== 'skill' || !details.get(k)?.after) continue;
      const scope = r.agentId === null ? 'global' : local;
      grant.set(scope, [...(grant.get(scope) ?? []), r.key]);
    }
  }
  const catalog =
    current && [...grant.values()].some((ids) => ids.length)
      ? (await get<{ skills: Skill[] }>('/api/settings/skills', signal)).skills
      : [];
  for (const [scope, ids] of grant)
    for (const skillId of ids) {
      const assignment = latest.get(key('skill', scope, skillId));
      const skill = catalog.find((s) => s.id === skillId);
      const ref = [
        cut ? 'as of ' + cut : 'current',
        assignment ? 'assignment ' + assignment.id : null,
        skill?.version,
      ]
        .filter(Boolean)
        .join(' · ');
      result.push(
        layer(
          'SKILL',
          scope + '/skill:' + skillId,
          ref,
          skill?.content,
          cut ? 'Historical skill body not recorded' : 'Assigned skill unavailable',
        ),
      );
    }
  return result;
}
