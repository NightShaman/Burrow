import { boundaryDiagnostic } from '../../src/diagnostic-boundary.mjs';
import { operationalEvent } from '../../src/operational-log.mjs';
import { TASK_PRIORITIES, TASK_STATUSES } from '../../src/task-board-store.mjs';

const paths = new Map([
  ['/api/reporting/usage', 'usage'],
  ['/api/reporting/runs', 'runs'],
  ['/api/reporting/tasks', 'tasks'],
]);

export function reportingOperation(method, pathname) {
  return method === 'GET' ? paths.get(pathname) : undefined;
}

const filterText = value => [...value].length <= 256 && value.trim() === value && !/[\x00-\x1f\x7f\ufffd]/u.test(value);
const filters = {
  usage: { workload: filterText, poolId: filterText, model: filterText, agentId: filterText, provider: filterText, connectionId: filterText, api: filterText,
    source: ['shared-boundary', 'legacy-openai-pool'], groupBy: ['workload','unit','none', 'source', 'agentId', 'model', 'poolId', 'connectionId', 'provider', 'api', 'outcome', 'attemptOutcome'],
    attemptOutcome: ['success', 'failure', 'cancelled', 'timeout'], outcome: ['success', 'failed', 'cancelled', 'pending'] },
  runs: { agentId: filterText, origin: ['operator', 'background', 'agent', 'mod'], outcome: ['completed', 'failed', 'cancelled'] },
  tasks: { projectId: filterText, assignedAgentId: filterText, status: TASK_STATUSES, priority: TASK_PRIORITIES },
};
const utcDate = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const dayMs = 86_400_000;
const maxConcurrentReports = 4;

function canonicalDate(value) {
  if (!value || !utcDate.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  // Date.parse can normalize invalid dates or 24:00 to the following day.
  return iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}

function parseReportingQuery(operation, params) {
  const timeSeries = operation !== 'tasks';
  const allowed = new Set(['from', 'to', ...(timeSeries ? ['bucket'] : []), ...Object.keys(filters[operation])]);
  const values = Object.create(null);
  for (const [key, value] of params) {
    if (!allowed.has(key) || Object.hasOwn(values, key) || !value) return null;
    values[key] = value;
  }
  if (timeSeries && !['hour', 'day'].includes(values.bucket)) return null;
  const from = canonicalDate(values.from);
  const to = canonicalDate(values.to);
  if (timeSeries || values.from || values.to) {
    if (!from || !to) return null;
    const span = Date.parse(to) - Date.parse(from);
    if (span <= 0 || span > (values.bucket === 'hour' ? 31 : 366) * dayMs) return null;
  }
  for (const [name, rule] of Object.entries(filters[operation])) {
    if (!Object.hasOwn(values, name)) continue;
    if (!(typeof rule === 'function' ? rule(values[name]) : rule.includes(values[name]))) return null;
  }
  return { ...values, from, to };
}

export function createReportingRoutes({ reporting, sendJson, authorizeRequest, bearerToken, serverLogger }) {
  let active = 0;
  return async function reportingRoute({ req, res, url, internal }) {
    const operation = reportingOperation(req.method, url.pathname);
    if (!operation) return false;

    res.setHeader('cache-control', 'private, no-store');
    if (internal || !bearerToken(req)) {
      res.setHeader('www-authenticate', 'Bearer');
      sendJson(res, 401, { ok: false, error: 'reporting_token_required' });
      return true;
    }
    try {
      if (!await authorizeRequest(req, res, url)) return true;
      // Keep this boundary scoped even if the shared authorization flow changes.
      if (!req.burrowApiToken?.scopes.includes('reporting:read')) {
        sendJson(res, 403, { ok: false, error: 'api_token_forbidden' });
        return true;
      }
      const query = parseReportingQuery(operation, url.searchParams);
      if (!query) {
        sendJson(res, 400, { ok: false, error: 'invalid_reporting_query' });
        return true;
      }
      if (active >= maxConcurrentReports) {
        operationalEvent(serverLogger, 'reporting_unavailable', { operation, reason: 'capacity' }, { component: 'reporting' });
        sendJson(res, 503, { ok: false, error: 'reporting_unavailable' });
        return true;
      }
      active++;
      try {
        sendJson(res, 200, { ok: true, ...await reporting[operation](query) });
      } finally {
        active--;
      }
    } catch (error) {
      const stage = error?.diagnostic?.stage;
      const reason = stage === 'checkout' || stage === 'statement' ? stage : 'unavailable';
      const { errorCode } = boundaryDiagnostic(error, reason);
      operationalEvent(serverLogger, 'reporting_unavailable', { operation, reason, errorCode }, { component: 'reporting' });
      sendJson(res, 503, { ok: false, error: 'reporting_unavailable' });
    }
    return true;
  };
}
