import { coreApiCaller } from './core-api-dispatch.mjs';
// Core-owned compatibility policy. A manifest name or system flag is not trust.
const CAPABILITY = 'execution-provider-v1';
import { knownExecutionProvider, acceptsExecutionSource, legacyExecutionProviders } from './execution-provider-policy.mjs';

export function isOperatorModAction(req) {
  if (coreApiCaller(req)) return true; // Trusted Core API authority, not a fabricated human login.
  if (req?.burrowApiToken || !req?.burrowVerifiedAuth) return false;
  const auth = req.burrowVerifiedAuth;
  return (auth.enabled === true && auth.authenticated === true) || (auth.enabled === false && auth.authenticated === false);
}

export function trustedExecutionProviderSource(id, value) {
  if (typeof value !== 'string') return false;
  const input = value.startsWith('git@github.com:') ? `ssh://git@github.com/${value.slice('git@github.com:'.length)}` : value;
  try {
    const url = new URL(input);
    if (url.hostname.toLowerCase() !== 'github.com' || url.port || url.search || url.hash || url.password) return false;
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return false;
    if (url.username && !(url.protocol === 'ssh:' && url.username === 'git')) return false;
    return acceptsExecutionSource(id, url.pathname.replace(/^\//, '').replace(/\.git$/, '').toLowerCase());
  } catch { return false; }
}

export async function executionProviderEligibility(repository, mod, candidateInstallation = null) {
  if (!knownExecutionProvider(mod?.id) || mod.status === 'failed' || mod.manifest?.system !== true || !mod.systemCapabilities?.includes(CAPABILITY)) return { eligible: false, reason: 'provider_declaration_ineligible' };
  const installation = candidateInstallation || await repository.executionProviderInstallation(mod.id);
  if (!installation || !trustedExecutionProviderSource(mod.id, installation.source_url) || !/^[a-f0-9]{64}$/i.test(installation.archive_sha256 || '') || installation.version !== mod.manifest.version) return { eligible: false, reason: 'provider_installation_provenance_unverified' };
  return { eligible: true };
}

export async function approveOperatorExecutionProvider(repository, mod, { restoreRevoked = false, candidateInstallation = null } = {}) {
  if (!(await executionProviderEligibility(repository, mod, candidateInstallation)).eligible) return null;
  return repository.grantExecutionProvider(mod.id, { restoreRevoked });
}

export async function migrateLegacyExecutionProviderApproval({ repositoryFactory, mods, agents, logger = console }) {
  const repository = await repositoryFactory();
  try {
    await repository.transaction(async tx => {
      // One startup adoption pass, not an ongoing source of authority for later
      // agent-driven installation or assignment changes.
      if (!await tx.beginExecutionProviderApprovalMigration()) return;
      for (const id of legacyExecutionProviders()) {
        const mod = mods.find(entry => entry.id === id);
        const enabled = [true, 1].includes((await tx.lifecycle(id))?.enabled);
        const assigned = agents.some(agent => agent.executionEnvironment?.kind === 'remote' && agent.executionEnvironment.providerId === id);
        if (!mod || !enabled || !assigned) continue;
        const eligibility = await executionProviderEligibility(tx, mod);
        if (!eligibility.eligible) {
          logger.warn?.(`${id} legacy execution approval not adopted: ${eligibility.reason}`);
          continue;
        }
        // INSERT-only: any existing row, including an explicit empty revocation,
        // wins. No mod-owned settings or other capability is imported.
        await tx.grantExecutionProvider(id, { restoreRevoked: false });
      }
    });
  } finally { await repository.close(); }
}
