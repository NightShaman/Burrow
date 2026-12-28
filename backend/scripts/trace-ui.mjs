#!/usr/bin/env node
import { childTracePrefix } from '../src/postgres-child-retention.mjs';
import http from 'node:http';
import { bindTraceReader, traceDatabase } from '../src/postgres-trace-store.mjs';
import { createPostgresPool,postgresConfig } from '../src/postgres-foundation.mjs';
import { resolvePostgresRuntimeEnv } from '../src/postgres-startup.mjs';
import { loadBurrowConfig, resolveRuntimeStateConfig } from '../src/config.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = 8765;
const MAX_SCAN_DEPTH = 4;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readJsonlFile(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function walkFiles(dir, depth = 0) {
  if (depth > MAX_SCAN_DEPTH) return [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkFiles(entryPath, depth + 1));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

function newestString(current, candidate) {
  return asString(candidate) ?? current;
}

function collectFromValue(value, summary) {
  if (Array.isArray(value)) {
    for (const item of value) collectFromValue(item, summary);
    return;
  }
  if (!isObject(value)) return;

  const type = asString(value.type)?.toLowerCase() ?? '';
  const event = asString(value.event)?.toLowerCase() ?? '';
  const name = asString(value.name)?.toLowerCase() ?? '';
  const kind = `${type} ${event} ${name}`;

  summary.latestSummary = summary.latestSummary ?? asString(value.summary);
  summary.latestSummary = newestString(summary.latestSummary, value.answer);
  summary.latestSummary = newestString(summary.latestSummary, value.finalAnswer);
  summary.latestSummary = newestString(summary.latestSummary, value.final_answer);

  if (isObject(value.result)) {
    summary.latestSummary = summary.latestSummary ?? asString(value.result.summary);
    summary.latestSummary = newestString(summary.latestSummary, value.result.answer);
  }

  if (isObject(value.output)) {
    summary.latestSummary = summary.latestSummary ?? asString(value.output.summary);
    summary.latestSummary = newestString(summary.latestSummary, value.output.answer);
  }

  summary.verificationStatus = newestString(summary.verificationStatus, value.verificationStatus);
  summary.verificationStatus = newestString(summary.verificationStatus, value.verification_status);
  if (isObject(value.verification)) {
    summary.verificationStatus = newestString(summary.verificationStatus, value.verification.status);
    summary.verificationStatus = newestString(summary.verificationStatus, value.verification.verdict);
    summary.verificationStatus = newestString(summary.verificationStatus, value.verification.result);
  }

  summary.commitStatus = newestString(summary.commitStatus, value.commitStatus);
  summary.commitStatus = newestString(summary.commitStatus, value.commit_status);
  if (isObject(value.commit)) {
    summary.commitStatus = newestString(summary.commitStatus, value.commit.status);
    summary.commitStatus = newestString(summary.commitStatus, value.commit.result);
    summary.commitStatus = newestString(summary.commitStatus, value.commit.sha);
  }

  if (Array.isArray(value.proposedActions)) summary.proposedActionCount += value.proposedActions.length;
  if (Array.isArray(value.proposed_actions)) summary.proposedActionCount += value.proposed_actions.length;
  if (Array.isArray(value.executedActions)) summary.executedActionCount += value.executedActions.length;
  if (Array.isArray(value.executed_actions)) summary.executedActionCount += value.executed_actions.length;
  if (Array.isArray(value.toolOutputs)) summary.executedActionCount += value.toolOutputs.length;
  if (Array.isArray(value.tool_outputs)) summary.executedActionCount += value.tool_outputs.length;

  if (Array.isArray(value.actions)) {
    if (kind.includes('execut') || kind.includes('tool-output') || kind.includes('tool output')) {
      summary.executedActionCount += value.actions.length;
    } else {
      summary.proposedActionCount += value.actions.length;
    }
  }

  if (kind.includes('propos') && (value.tool || value.command || value.filePath || value.file_path)) {
    summary.proposedActionCount += 1;
  }
  if ((kind.includes('execut') || kind.includes('tool-output') || kind.includes('tool output')) && (value.tool || value.command || value.filePath || value.file_path)) {
    summary.executedActionCount += 1;
  }

  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') collectFromValue(nested, summary);
  }
}

async function findRunDir(rootDir, runId) {
  const direct = path.join(rootDir, runId);
  if (await exists(direct)) return direct;
  if (path.basename(rootDir) === runId && await exists(rootDir)) return rootDir;
  return direct;
}

function* artifactValues(name, raw) {
  if (/\.(md|txt)$/iu.test(name)) {
    if (raw.trim()) yield {answer:raw.trim()};
    return;
  }
  for (const line of /\.json$/iu.test(name) ? [raw] : raw.split('\n')) {
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    yield value;
  }
}

// Child-only imports have no parent timestamps. Discover their encoded
// owners once per listing, without treating individual children as runs.
async function viewerRuns(db, rootDir, runId = null) {
  const root = db.key(rootDir);
  const matches = locator => (locator.startsWith(root+'/') || (runId && locator===root))
    && (!runId || path.posix.basename(locator)===runId);
  const {rows} = await db.pool.query(`SELECT locator,created_at,updated_at FROM trace_runs
    WHERE (starts_with(locator,$1 || '/') OR ($2::text IS NOT NULL AND locator=$1))
      AND ($2 IS NULL OR run_id=$2)`,[root,runId]);
  const runs = new Map(rows.map(row=>[row.locator,row]));
  const prefix = childTracePrefix(root).slice(0,-2);
  const children = await db.pool.query(`SELECT child_id FROM subagent_documents
      WHERE starts_with(child_id,$1) AND (kind='receipt' OR kind LIKE 'artifact:%')
    UNION SELECT child_id FROM subagent_history WHERE starts_with(child_id,$1)
    UNION SELECT child_id FROM subagent_chunks WHERE starts_with(child_id,$1)`,[prefix]);
  for (const {child_id} of children.rows) {
    const encoded = /^child:("(?:[^"\\]|\\.)*"):\[/u.exec(child_id);
    if (!encoded) continue;
    const locator = JSON.parse(encoded[1]);
    if (matches(locator) && !runs.has(locator)) runs.set(locator,{locator});
  }
  return runs;
}

async function childFiles(db,runDir) {
  const prefix = childTracePrefix(db.key(runDir));
  const files = new Map();
  const add = (id,name,value) => {
    const lineage = JSON.parse(id.slice(prefix.length));
    const file = [...lineage.flatMap(child=>['subagents',child]),name].join('/');
    if (file.split('/').length-1 > MAX_SCAN_DEPTH) return;
    if (!files.has(file)) files.set(file,[]);
    files.get(file).push(value);
  };
  const {rows} = await db.pool.query(`SELECT child_id,kind,body,NULL::bigint AS seq FROM subagent_documents
    WHERE starts_with(child_id,$1) AND (kind='receipt' OR kind LIKE 'artifact:%.json')
    UNION ALL SELECT child_id,stream,body,seq FROM subagent_history WHERE starts_with(child_id,$1)
    ORDER BY seq`,[prefix]);
  for (const {child_id,kind,body} of rows) {
    const name = kind==='receipt' ? 'receipt.json' : kind.replace(/^artifact:/u,'artifacts/');
    add(child_id,name,body);
  }
  const chunks = await db.pool.query(`SELECT child_id,name,string_agg(content,''::bytea ORDER BY seq) AS bytes
    FROM subagent_chunks WHERE starts_with(child_id,$1) AND name ~* '(summary|answer|result|final).*[.](md|txt)$|[.](jsonl?|ndjson)$'
    GROUP BY child_id,name`,[prefix]);
  for (const {child_id,name,bytes} of chunks.rows) {
    for (const value of artifactValues(name,bytes.toString('utf8'))) add(child_id,`artifacts/${name}`,value);
  }
  return files;
}

export async function summarizeTraceRun(rootDir, runId) {
  const db = traceDatabase(rootDir);
  if (!runId || path.basename(runId)!==runId || runId==='.' || runId==='..') return null;
  let runDir, stat;
  if (db) {
    // Prefer the exact path. A bare ID below a container is usable only
    // when it names one occurrence, never the first of several sessions.
    const root = db.key(rootDir);
    const direct = db.key(path.join(rootDir,runId));
    const runs = await viewerRuns(db,rootDir,runId);
    const row = runs.get(direct) ?? runs.get(root) ?? (runs.size===1 ? runs.values().next().value : null);
    return row ? summarizeRow(db,row) : null;
  } else {
    runDir = await findRunDir(rootDir,runId);
    try { stat = await fs.stat(runDir); }
    catch (error) { if (error.code==='ENOENT') return null; throw error; }
  }
  return summarizeFiles(null,runDir,runId,stat);
}

function summarizeRow(db,row) {
  const dir = path.join(db.root,row.locator.slice(db.scope.length+1));
  if (db.key(dir)!==row.locator) throw new Error('invalid_trace_locator');
  return summarizeFiles(db,dir,path.basename(dir),{
    birthtime:row.created_at && new Date(row.created_at),
    mtime:row.updated_at && new Date(row.updated_at),
  });
}

async function summarizeFiles(db,runDir,runId,stat) {
  const summary = {
    runId,
    path: runDir,
    createdAt: stat.birthtime?.toISOString() ?? null,
    updatedAt: stat.mtime?.toISOString() ?? null,
    latestSummary: null,
    verificationStatus: null,
    proposedActionCount: 0,
    executedActionCount: 0,
    commitStatus: null,
  };

  if (db) {
    // Sort by the historical relative path, not the storage key.
    const files = new Map((await db.names(runDir)).map(name=>[
      name.startsWith('./') ? name.slice(2) : `artifacts/${name}`, name]));
    const streams=['events.jsonl','events-stream.jsonl','model.jsonl','memory.jsonl','router.jsonl','tool-calls.jsonl','verifier.jsonl'];
    const children = await childFiles(db,runDir);
    for (const file of [...files.keys(),...streams,...children.keys()].sort()) {
      if (children.has(file)) {
        collectFromValue(children.get(file),summary);
        continue;
      }
      if (streams.includes(file)) {
        await db.visit(path.join(runDir,file),record=>collectFromValue(record,summary));
        continue;
      }
      const name=files.get(file);
      if (!/\.(jsonl?|ndjson)$/iu.test(name) && !/(summary|answer|result|final).*\.(md|txt)$/iu.test(path.basename(name))) continue;
      const raw = (await db.artifact(runDir,name))?.bytes.toString('utf8');
      if (raw) for (const value of artifactValues(name,raw)) collectFromValue(value,summary);
    }
    return summary;
  }
  const files = await walkFiles(runDir);
  files.sort();

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const base = path.basename(file).toLowerCase();

    if (ext === '.json') {
      const json = await readJsonFile(file);
      if (json) collectFromValue(json, summary);
    } else if (ext === '.jsonl' || ext === '.ndjson') {
      for (const json of await readJsonlFile(file)) collectFromValue(json, summary);
    } else if ((ext === '.md' || ext === '.txt') && /summary|answer|result|final/u.test(base)) {
      try {
        const text = (await fs.readFile(file, 'utf8')).trim();
        if (text) summary.latestSummary = text;
      } catch {
        // Ignore unreadable optional files.
      }
    }
  }

  return summary;
}

export async function listTraceRuns(rootDir) {
  const runs = [];
  let visited = 0;
  async function scan(dir, depth) {
    if (depth > 4 || ++visited > 10000) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    // A run owns evidence files; container directories must never aggregate children.
    if (depth > 0 && entries.some((entry) => entry.isFile() && /\.(jsonl?|ndjson|md|txt)$/u.test(entry.name))) {
      try { const summary = await summarizeTraceRun(path.dirname(dir), path.basename(dir)); if (summary) runs.push(summary); } catch {}
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) await scan(path.join(dir, entry.name), depth + 1);
  }
  const db = traceDatabase(rootDir);
  if (db) {
    for (const row of (await viewerRuns(db,rootDir)).values()) runs.push(await summarizeRow(db,row));
  } else await scan(rootDir, 0);

  runs.sort((a, b) => {
    if (!a.updatedAt || !b.updatedAt) return Number(!!b.updatedAt)-Number(!!a.updatedAt) || b.runId.localeCompare(a.runId);
    const byUpdated = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (byUpdated !== 0) return byUpdated;
    return b.runId.localeCompare(a.runId);
  });
  return runs;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderValue(value, fallback = '—') {
  const text = asString(value);
  return escapeHtml(text ?? fallback);
}

function renderPage(runs) {
  const latest = runs[0] ?? null;
  const rows = runs.map((run) => `
    <tr>
      <td><code>${escapeHtml(run.runId)}</code></td>
      <td>${run.updatedAt ? escapeHtml(new Date(run.updatedAt).toLocaleString()) : '—'}</td>
      <td>${renderValue(run.verificationStatus)}</td>
      <td>${escapeHtml(run.proposedActionCount)}</td>
      <td>${escapeHtml(run.executedActionCount)}</td>
      <td>${renderValue(run.commitStatus)}</td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Burrow Trace UI</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; padding: 2rem; background: Canvas; color: CanvasText; }
    main { max-width: 1100px; margin: 0 auto; }
    h1 { margin-top: 0; }
    .card { border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 12px; padding: 1rem 1.25rem; margin: 1rem 0; background: color-mix(in srgb, Canvas 92%, CanvasText 8%); }
    .summary { white-space: pre-wrap; line-height: 1.45; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { text-align: left; padding: 0.65rem; border-bottom: 1px solid color-mix(in srgb, CanvasText 16%, transparent); vertical-align: top; }
    th { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.04em; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; }
    pre { overflow-x: auto; padding: 0.8rem; border-radius: 8px; background: color-mix(in srgb, CanvasText 10%, transparent); }
    .muted { opacity: 0.72; }
  </style>
</head>
<body>
  <main>
    <h1>Burrow Trace UI</h1>
    <p class="muted">Recent trace runs from the configured runtime cache trace root.</p>

    <section class="card">
      <h2>Latest Summary</h2>
      ${latest ? `<p><strong>Run:</strong> <code>${escapeHtml(latest.runId)}</code></p>
      <p><strong>Verification:</strong> ${renderValue(latest.verificationStatus)} &nbsp; <strong>Proposed actions:</strong> ${escapeHtml(latest.proposedActionCount)} &nbsp; <strong>Executed actions:</strong> ${escapeHtml(latest.executedActionCount)}${latest.commitStatus ? ` &nbsp; <strong>Commit:</strong> ${renderValue(latest.commitStatus)}` : ''}</p>
      <div class="summary">${renderValue(latest.latestSummary, 'No summary found for latest trace run.')}</div>` : '<p>No trace runs found.</p>'}
    </section>

    <section class="card">
      <h2>Copyable Commands</h2>
      <pre>node bin/burrow.mjs trace --root &lt;application-root&gt; --latest --tool-output</pre>
      <pre>npm run service:smoke</pre>
    </section>

    <section class="card">
      <h2>Recent Runs</h2>
      <table>
        <thead>
          <tr><th>Run</th><th>Updated</th><th>Verification</th><th>Proposed</th><th>Executed</th><th>Commit</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="6">No trace runs found.</td></tr>'}</tbody>
      </table>
    </section>
  </main>
</body>
</html>`;
}

function parsePort(argv) {
  const index = argv.indexOf('--port');
  if (index >= 0 && argv[index + 1]) {
    const parsed = Number.parseInt(argv[index + 1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const inline = argv.find((arg) => arg.startsWith('--port='));
  if (inline) {
    const parsed = Number.parseInt(inline.slice('--port='.length), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_PORT;
}

export async function serveTraceUi({ rootDir = path.join(process.cwd(), 'traces'), host = '127.0.0.1', port = DEFAULT_PORT } = {}) {
  const server = http.createServer(async (_req, res) => {
    try {
      const runs = await listTraceRuns(rootDir);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderPage(runs));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Trace UI error: ${error?.stack ?? error}`);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isCli) {
  const port = parsePort(process.argv.slice(2));
  const argv = process.argv.slice(2);
  const rootIndex = argv.indexOf('--root');
  if (rootIndex >= 0 && !argv[rootIndex + 1]) throw new Error('--root requires a directory');
  const applicationRoot = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : process.cwd());
  const loaded = await loadBurrowConfig({ rootDir: applicationRoot });
  const runtime = resolveRuntimeStateConfig({ rootDir: applicationRoot, loadedConfig: loaded.config });
  const rootDir = path.join(runtime.cacheRoot, 'traces');
  const env = resolvePostgresRuntimeEnv({ runtimeRoot:runtime.runtimeRoot });
  let pool, unbind;
  if (env.BURROW_POSTGRES_URL || env.DATABASE_URL || (env.BURROW_POSTGRES_HOST &&
      (!path.isAbsolute(env.BURROW_POSTGRES_HOST) || await exists(env.BURROW_POSTGRES_HOST)))) {
    pool = createPostgresPool({config:postgresConfig(env)});
    // An empty database is not a trace authority. Never hide connection or permissions errors.
    const {rows} = await pool.query("SELECT to_regclass('trace_runs') IS NOT NULL AS installed");
    if (rows[0].installed) unbind = bindTraceReader({pool,root:rootDir});
    else { await pool.end(); pool = null; }
  }
  const server = await serveTraceUi({ rootDir, port });
  server.once('close',()=>{ unbind?.(); void pool?.end(); });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Trace UI listening on http://127.0.0.1:${actualPort}`);
}
