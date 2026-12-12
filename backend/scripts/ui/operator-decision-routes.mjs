import { browserOriginConfig, browserRequestPolicy } from '../../src/browser-origin-policy.mjs';

// Core Operator Decisions is an operator-only surface. Reading a pending
// question or answering it is the Boss's own authority, never a capability an
// agent, an installed mod or a scoped API token can borrow: internal Core API
// callers (including Backdoor), bearer tokens and unauthenticated browsers are
// refused here even though the same process serves agent-facing routes.
const STATUSES = new Set(['pending', 'answered']);
// Store failures the HTTP contract names. Anything else is a runtime fault and
// stays a 500 through the server's own failure path.
const STORE_STATUS = new Set([400, 404, 409]);
const BODY_STATUS = new Set([400, 408, 413]);
const SAFE_ERROR = /^[a-z][a-z0-9_]*$/;
const MAX_CURSOR_CHARS = 1024;
const MAX_ANSWERED_BY_CHARS = 256;

// Mirrors the operator gate used by conversation settings: a configured auth
// mode requires a verified session, and an existing no-auth installation (the
// default local install) stays usable without inventing a fabricated login.
function operatorAuthorized(req, internal) {
  if (internal || req?.burrowApiToken) return false;
  const auth = req?.burrowVerifiedAuth;
  if (!auth) return false;
  return (
    (auth.enabled === true && auth.authenticated === true) || (auth.enabled === false && auth.authenticated === false)
  );
}

function errorCode(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return SAFE_ERROR.test(message) ? message : fallback;
}

export function createOperatorDecisionRoutes({
  decisions,
  readJsonBody,
  sendJson,
  operatorIdentity = null,
  decisionStreams = new Set(),
  originConfig = browserOriginConfig,
  heartbeatMs = 15000,
  coalesceMs = 50,
} = {}) {
  const fail = (res, status, error) => {
    sendJson(res, status, { ok: false, error });
    return true;
  };

  // An operator identity is derived from the verified session only. A request
  // body can never name who answered; an unidentified local operator is the
  // single default installation operator.
  const answeredBy = async (req) => {
    if (typeof operatorIdentity !== 'function') return 'default';
    let value;
    try {
      value = await operatorIdentity(req);
    } catch {
      return 'default';
    }
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed && trimmed.length <= MAX_ANSWERED_BY_CHARS ? trimmed : 'default';
  };

  return async function handleOperatorDecisionRoute({ req, res, url, internal } = {}) {
    if (url.pathname !== '/api/operator-decisions' && !url.pathname.startsWith('/api/operator-decisions/'))
      return false;

    // Re-check browser provenance with origin checking forced on. The global
    // BURROW_UI_ORIGIN_CHECK=false opt-out exists for custom deployments; it
    // must not turn a credentialed cross-site page into an operator answering
    // decisions. Configured BURROW_UI_ALLOWED_ORIGINS still apply, and the
    // same call keeps the JSON content-type requirement that stops a cross-site
    // form post from reaching the store.
    const policy = browserRequestPolicy(req, url, { ...originConfig(), checkOrigin: true });
    if (policy.error) return fail(res, policy.status, policy.error);
    if (!operatorAuthorized(req, internal)) return fail(res, 403, 'boss_authorization_required');

    res.setHeader?.('cache-control', 'private, no-store');
    const store = typeof decisions === 'function' ? decisions() : decisions;
    if (!store) return fail(res, 503, 'operator_decisions_unavailable');

    if (url.pathname === '/api/operator-decisions') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed');
      const params = url.searchParams;
      if (params.getAll('status').length > 1 || params.getAll('cursor').length > 1)
        return fail(res, 400, 'operator_decision_query_invalid');
      const status = params.has('status') ? params.get('status') : 'pending';
      if (!STATUSES.has(status)) return fail(res, 400, 'operator_decision_status_invalid');
      let cursor = null;
      if (params.has('cursor')) {
        cursor = params.get('cursor');
        if (!cursor || cursor.length > MAX_CURSOR_CHARS) return fail(res, 400, 'operator_decision_cursor_invalid');
      }
      let page;
      try {
        page = await store.list({ status, cursor }, { operator: true });
      } catch (error) {
        if (!STORE_STATUS.has(Number(error?.statusCode))) throw error;
        return fail(res, Number(error.statusCode), errorCode(error, 'operator_decision_list_failed'));
      }
      // Keep every documented key present even when the store omits one: the
      // operator view pages on nextCursor and renders the pending badge.
      sendJson(res, 200, {
        ok: true,
        pendingCount: page?.pendingCount ?? 0,
        decisions: page?.decisions ?? [],
        nextCursor: page?.nextCursor ?? null,
      });
      return true;
    }

    if (url.pathname === '/api/operator-decisions/events') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed');
      if (typeof store.subscribe !== 'function') return fail(res, 503, 'operator_decisions_unavailable');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      let closed = false,
        pending = null,
        unsubscribe = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        decisionStreams.delete(close);
        try {
          unsubscribe?.();
        } catch {
          /* A failed unsubscribe must not keep the response open. */
        }
        unsubscribe = null;
        clearTimeout(pending);
        clearInterval(heartbeat);
        res.off?.('close', cleanup);
        res.off?.('error', cleanup);
      };
      const close = () => {
        cleanup();
        res.end();
      };
      decisionStreams.add(close);
      const write = (frame) => {
        if (closed) return;
        if (res.destroyed || res.writableEnded || res.writableNeedDrain) {
          cleanup();
          res.end();
          return;
        }
        try {
          res.write(frame);
        } catch {
          cleanup();
        }
      };
      // Standard `message` frames carrying no decision data. A connection only
      // learns that something changed and refetches through the authorized
      // list route, so no question, context or answer rides the stream.
      const notify = () => write('data: {}\n\n');
      const heartbeat = setInterval(() => write(': heartbeat\n\n'), heartbeatMs);
      heartbeat.unref?.();
      res.on('close', cleanup);
      res.on('error', cleanup);
      try {
        unsubscribe = store.subscribe(() => {
          if (closed || pending) return;
          pending = setTimeout(() => {
            pending = null;
            notify();
          }, coalesceMs);
          pending.unref?.();
        });
      } catch {
        cleanup();
        res.end();
        return true;
      }
      // The socket can close while subscribe is still registering.
      if (closed) {
        try {
          unsubscribe?.();
        } catch {
          /* already torn down */
        }
        unsubscribe = null;
        return true;
      }
      notify(); // Initial catch-up, including changes during authorization.
      return true;
    }

    const route = /^\/api\/operator-decisions\/([^/]+)\/answer$/.exec(url.pathname);
    if (!route) return fail(res, 404, 'not_found');
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed');
    let id;
    try {
      id = decodeURIComponent(route[1]);
    } catch {
      return fail(res, 400, 'operator_decision_id_invalid');
    }
    if (!id) return fail(res, 400, 'operator_decision_id_invalid');

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (!BODY_STATUS.has(Number(error?.statusCode))) throw error;
      return fail(res, Number(error.statusCode), errorCode(error, 'operator_decision_answer_invalid'));
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return fail(res, 400, 'operator_decision_answer_invalid');
    const hasOption = Object.hasOwn(body, 'optionIndex'),
      hasText = Object.hasOwn(body, 'text');
    if (hasOption && hasText) return fail(res, 400, 'operator_decision_answer_ambiguous');
    if (!hasOption && !hasText) return fail(res, 400, 'operator_decision_answer_required');
    if (hasOption && !(Number.isInteger(body.optionIndex) && body.optionIndex >= 0))
      return fail(res, 400, 'operator_decision_option_index_invalid');
    if (hasText && !(typeof body.text === 'string' && body.text.trim()))
      return fail(res, 400, 'operator_decision_answer_text_invalid');

    // Build the store payload explicitly. Extra body fields, including any
    // attempt to name answeredBy, never reach the store.
    const reply = hasText ? { id, text: body.text } : { id, optionIndex: body.optionIndex };
    let decision;
    try {
      decision = await store.answer(reply, { operator: true, answeredBy: await answeredBy(req) });
    } catch (error) {
      if (!STORE_STATUS.has(Number(error?.statusCode))) throw error;
      return fail(res, Number(error.statusCode), errorCode(error, 'operator_decision_answer_failed'));
    }
    if (!decision) return fail(res, 404, 'operator_decision_not_found');
    sendJson(res, 200, { ok: true, decision });
    return true;
  };
}
