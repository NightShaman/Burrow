export function projectContextRoute(view) {
  const route = view?.projectContextRoute;
  if (route === undefined && view?.projectContext !== true) return null;
  if (view.projectContext !== true || !route || typeof route.path !== 'string' ||
      !route.path.startsWith('/') || /[?#]/.test(route.path) ||
      ![route.bind, route.revoke, route.restricted, route.delegated, route.recipientField, route.skillsField].every(v => typeof v === 'string' && v.trim()) ||
      route.recipientField === route.skillsField || route.bind === route.revoke || route.restricted === route.delegated) throw Error('invalid_project_context_route');
  if (route.assignmentsField !== undefined && (typeof route.assignmentsField !== 'string' ||
      !route.assignmentsField.trim() || [route.recipientField, route.skillsField].includes(route.assignmentsField)))
    throw Error('invalid_project_context_route');
  return route;
}

// Select only from the verified request, never the Mod response or settings.
export function projectContextWrite(route, method, path, body) {
  if (!route || method !== 'POST' || path !== route.path) return null;
  if (body?.action === route.revoke) return { revoke:true };
  if (body?.action !== route.bind) return null;
  const mode = body.input?.mode;
  if (mode !== route.restricted && mode !== route.delegated)
    throw Object.assign(Error('project_directive_invalid'), {statusCode:400});
  return { revoke:false, delegated:mode === route.delegated,
    ...(route.assignmentsField ? { skillAssignments: Object.hasOwn(body.input, route.assignmentsField) ? body.input[route.assignmentsField] : [] } : {}),
    recipientId: body.input[route.recipientField], directiveSkillIds: body.input[route.skillsField] };
}
