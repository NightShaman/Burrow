import { forgeReferencePreview } from '../../src/forge-reference-preview.mjs';
import { imageValidationMessage } from '../../src/model-adapters/image-generation-options.mjs';
import { classifyModelFailure } from '../../src/model-failure.mjs';
import { artifactResponseHeaders } from '../../src/artifact-response-policy.mjs';
import { promises as fs } from 'node:fs';

function galleryFolderId(url) {
  try { return decodeURIComponent(url.pathname.split('/').at(-1)); }
  catch { throw Object.assign(new Error('forge_gallery_request_invalid'), { statusCode: 400 }); }
}

export function createForgeRoutes({ store, room, readJsonBody, sendJson }) {
  return async ({ req, res, url }) => {
    if (!url.pathname.startsWith('/api/forge/') && url.pathname !== '/api/archive/forge') return false;
    try {
      const forge = store();
      if (req.method === 'GET' && url.pathname === '/api/archive/forge') sendJson(res, 200, { records: await forge.archive() });
      else if (req.method === 'GET' && url.pathname === '/api/forge/gallery') sendJson(res, 200, { ok: true, ...await forge.gallery() });
      else if (req.method === 'POST' && url.pathname === '/api/forge/gallery/folders') sendJson(res, 201, { ok: true, folder: await forge.createGalleryFolder(await readJsonBody(req)) });
      else if (req.method === 'PATCH' && /^\/api\/forge\/gallery\/folders\/[^/]+$/.test(url.pathname)) {
        const id = galleryFolderId(url);
        sendJson(res, 200, { ok: true, folder: await forge.updateGalleryFolder(id, await readJsonBody(req)) });
      }
      else if (req.method === 'DELETE' && /^\/api\/forge\/gallery\/folders\/[^/]+$/.test(url.pathname)) {
        const id = galleryFolderId(url);
        sendJson(res, 200, { ok: true, ...await forge.deleteGalleryFolder(id) });
      }
      else if (req.method === 'PUT' && url.pathname === '/api/forge/gallery/images') sendJson(res, 200, { ok: true, ...await forge.moveGalleryImages(await readJsonBody(req)) });
      else if (req.method === 'PUT' && /^\/api\/forge\/gallery\/images\/[^/]+\/[^/]+$/.test(url.pathname)) {
        const [, , , , , jobId, artifactId] = url.pathname.split('/');
        sendJson(res, 200, { ok: true, ...await forge.moveGalleryImage(decodeURIComponent(jobId), decodeURIComponent(artifactId), await readJsonBody(req)) });
      }
      else if (req.method === 'DELETE' && /^\/api\/forge\/gallery\/images\/[^/]+\/[^/]+$/.test(url.pathname)) {
        const [, , , , , jobId, artifactId] = url.pathname.split('/');
        sendJson(res, 200, { ok: true, ...await forge.deleteGalleryImage(decodeURIComponent(jobId), decodeURIComponent(artifactId)) });
      }
      else if (req.method === 'GET' && url.pathname === '/api/forge/catalog') sendJson(res, 200, await forge.catalog());
      else if (req.method === 'GET' && url.pathname === '/api/forge/selections') sendJson(res, 200, { ok: true, selections: await forge.selections() });
      else if (req.method === 'PUT' && url.pathname === '/api/forge/selections') sendJson(res, 200, { ok: true, selections: await forge.setSelection(await readJsonBody(req)) });
      else if (req.method === 'GET' && url.pathname === '/api/forge/jobs') sendJson(res, 200, { ok: true, jobs: await forge.list() });
      else if (req.method === 'POST' && url.pathname === '/api/forge/jobs') { const result = await forge.create(await readJsonBody(req)); sendJson(res, result.replayed ? 200 : 202, { ok: true, ...result }); }
      else {
        const match = url.pathname.match(/^\/api\/forge\/jobs\/([^/]+)(?:\/(attach|artifacts|references)(?:\/([^/]+))?)?$/);
        if (!match) { sendJson(res, 404, { ok: false, error: 'forge_job_not_found' }); return true; }
        const [, id, action, artifactId] = match;
        if (req.method === 'GET' && !action) { await forge.owner(); sendJson(res, 200, { ok: true, job: forge.public(await forge.get(id)) }); }
        else if (req.method === 'DELETE' && !action) { await forge.delete(id); sendJson(res, 200, { ok: true }); }
        else if (req.method === 'POST' && action === 'attach') sendJson(res, 200, { ok: true, attachment: await forge.attach(id, await readJsonBody(req)) });
        else if (req.method === 'GET' && action === 'references') {
          const source = /^(0|[1-9][0-9]*)$/.test(artifactId) && Number(artifactId) <= 2147483647
            ? await forgeReferencePreview(forge, id, Number(artifactId), room) : null;
          if (!source) sendJson(res, 404, { ok: false, error: 'forge_reference_unavailable' });
          else {
            res.writeHead(200, { 'content-type': source.mimeType, 'content-length': source.bytes.length,
              ...artifactResponseHeaders({ name: 'reference', mimeType: source.mimeType }) });
            res.end(source.bytes);
          }
        }
        else if (req.method === 'GET' && action === 'artifacts' && artifactId) { const { artifact, resolved } = await forge.artifact(id, artifactId); const bytes = await fs.readFile(resolved.filePath); res.writeHead(200, { 'content-type': artifact.mimeType, 'content-length': bytes.length, ...artifactResponseHeaders({ name: artifact.name, mimeType: artifact.mimeType, download: url.searchParams.get('download') === '1' }) }); res.end(bytes); }
        else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
    } catch (error) {
      const message = imageValidationMessage(error);
      if (message) {
        sendJson(res, 400, { ok: false, error: 'forge_request_invalid', message });
        return true;
      }
      if (['prompt_context_over_budget', 'request_body_too_large'].includes(error.message)) {
        sendJson(res, 413, { ok: false, error: error.message });
        return true;
      }
      if (error.message === 'reference_image_limit_exceeded' && Number.isInteger(error.requestedImages) && Number.isInteger(error.maxImages)) {
        sendJson(res, 400, { ok: false, error: error.message, requestedImages: error.requestedImages, maxImages: error.maxImages });
        return true;
      }
      sendJson(res, error.statusCode || 500, { ok: false, error: error.statusCode ? classifyModelFailure(error).message : 'forge_unavailable', message: classifyModelFailure(error).message }); }
    return true;
  };
}
