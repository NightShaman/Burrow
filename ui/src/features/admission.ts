// A refusal describes this attempt only, not any earlier lost response.
export function admissionRefusal(cause: unknown, uncertain = false): string | undefined {
  const error = cause as { status?: number; code?: string; message?: string } | null;
  if (error?.status !== 413) return;
  const prefix = uncertain
    ? 'Retry refused. The earlier submission remains unconfirmed.'
    : 'This attempt was refused.';
  switch (error.code ?? error.message) {
    case 'prompt_context_over_budget':
      return `${prefix} The full request exceeds the model’s context window.`;
    case 'request_body_too_large':
      return `${prefix} The request is too large to send.`;
    default:
      return `${prefix} HTTP 413.`;
  }
}
