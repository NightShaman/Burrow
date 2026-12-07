import { secureUuid } from '../../app/secureUuid';
import { retainedOperation } from '../../app/durableOperation';

const profileDocumentKinds = ['SOUL', 'RULES', 'ORIENTATION', 'AGENT_RULES', 'TOOLS'] as const;

export const agentIdFromName = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
export function setupOperation({
  operatorName,
  operatorAvatar,
  name,
  avatar,
  soul,
  connectionId,
  model,
}: {
  operatorName: string;
  operatorAvatar: string;
  name: string;
  avatar: string;
  soul: string;
  connectionId: string;
  model: string;
}) {
  const key = 'hc.setupOperation';
  const payload = retainedOperation(key, () => ({
    operationId: secureUuid(),
    operator: { name: operatorName.trim(), avatar: operatorAvatar },
    agent: { id: agentIdFromName(name.trim()), name: name.trim(), enabled: true },
    agentIdentity: { avatar },
    documents: profileDocumentKinds.map((kind) => ({
      kind,
      markdown: kind === 'SOUL' ? soul : '',
    })),
    ...(connectionId && model ? { modelSelection: { connectionId, model } } : {}),
  }));
  // Only repair the known pre-agent-rules submission, including its retired
  // DREAM_MEMORY document. It never committed, so its durable ID is reusable.
  // Complete retained submissions, including PREFERENCES lost-response retries,
  // stay intact: the backend owns replay and retired-document normalization.
  const legacyKinds = ['SOUL', 'RULES', 'ORIENTATION', 'TOOLS', 'DREAM_MEMORY'];
  if (
    Array.isArray(payload.documents) &&
    payload.documents.length === legacyKinds.length &&
    payload.documents.every((doc) => typeof doc?.markdown === 'string') &&
    legacyKinds.every((kind) => payload.documents.filter((doc) => doc.kind === kind).length === 1)
  ) {
    const documents = [...payload.documents];
    documents.splice(documents.findIndex((doc) => doc.kind === 'ORIENTATION') + 1, 0, {
      kind: 'AGENT_RULES',
      markdown: '',
    });
    const repaired = { ...payload, documents };
    localStorage.setItem(key, JSON.stringify(repaired));
    payload.documents = documents;
  }
  return payload;
}
