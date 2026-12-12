// Only wire input is decorated. Never persist catalog prompts as user turns or
// register the provider clock with the local tool dispatcher.
export function applyPersistent(body, turn, profile, { hosted, chat, owner, estimate = false } = {}) {
  if (!turn) return;
  if (!estimate) turn.check();
  const state = turn.snapshot(),
    now = turn.now();
  if (!Array.isArray(body.input)) body.input = [{ role: 'user', content: body.input }];
  const budget = `Burrow operator time budget ends at ${state.deadline} UTC. Current UTC time: ${new Date(now).toISOString()}. This limit takes precedence over any later provider cutoff. Finish early when done; before time expires, summarize progress and remaining work. Do not extend your own budget.`;
  delete body.temperature;
  delete body.reasoning_effort;
  delete body.truncation;
  if (profile?.hosted && hosted) {
    body.reasoning = { experimental: { persistent: { deadline: '24h' } } };
    body.tools = [...(body.tools || []), { type: 'clock' }];
    const previous = turn.providerDeadlines.get(owner);
    const last = body.input.findLast((item) => item.type === 'reasoning_deadline');
    // If compression dropped the activation round retain its absolute cutoff.
    if (!last && previous) body.input.push(structuredClone(previous));
    const cutoff = Date.parse((last || previous)?.deadline);
    // A renewal grants 24h from now. Never roll on every tool request.
    const extension = state.extensions.at(-1);
    const renew = extension && (cutoff < now + 12 * 3600000 || cutoff < Date.parse(extension.at) + 24 * 3600000 - 1000);
    if (renew && cutoff < Date.parse(state.deadline)) {
      body.input.push({ type: 'configuration_update', reasoning: body.reasoning });
    }
    body.instructions = [body.instructions, budget].filter(Boolean).join('\n');
  } else if (chat && profile?.budget && profile.instructions) {
    body.reasoning = { effort: 'disabled' };
    const b = profile.budget;
    const deadline = b.deadline_template.replaceAll('{{ deadline }}', state.deadline);
    body.instructions = [body.instructions, profile.instructions, b.instructions, deadline, budget]
      .filter(Boolean)
      .join('\n');
  } else if (!estimate) throw new Error('conversation_persistent_unsupported');
}
