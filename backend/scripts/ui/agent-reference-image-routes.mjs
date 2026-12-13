import { classifyModelFailure } from '../../src/model-failure.mjs';
import { artifactResponseHeaders } from '../../src/artifact-response-policy.mjs';
import { REFERENCE_IMAGE_MAX_BYTES } from '../../src/model-adapters/reference-image-capability.mjs';

export function createAgentReferenceImageRoutes({ store, readJsonBody, sendJson }) {
  return async ({ req, res, url }) => {
    const match = /^\/api\/agents\/([^/]+)\/reference-image(\/content)?$/.exec(url.pathname);
    const sheets = /^\/api\/agents\/([^/]+)\/reference-sheets(?:\/([^/]+)(\/content)?)?$/.exec(url.pathname);
    if (!match && !sheets) return false;
    try {
      const agentId = decodeURIComponent((match ?? sheets)[1]);
      const images = store();
      if ((match?.[2] || sheets?.[3]) && req.method === 'GET') {
        const { image, bytes } = sheets ? await images.readSheet(agentId, sheets[2]) : await images.read(agentId, url.searchParams.get('id'));
        res.writeHead(200, { 'content-type': image.mimeType, 'content-length': bytes.length,
          ...artifactResponseHeaders({ name: image.fileName, mimeType: image.mimeType }) });
        res.end(bytes);
      } else if (sheets) {
        const [, , id, content] = sheets;
        let library;
        if (!id && req.method === 'GET') library = await images.library(agentId);
        else if (!id && req.method === 'POST') library = await images.addSheet(agentId,
          await readJsonBody(req, { maxBytes: Math.ceil(REFERENCE_IMAGE_MAX_BYTES / 3) * 4 + 2048 }));
        else if (id === 'portrait' && !content && req.method === 'PUT') library = await images.setSheetPortrait(agentId, await readJsonBody(req));
        else if (id === 'defaults' && !content && req.method === 'PUT') library = await images.setSheetDefaults(agentId, await readJsonBody(req));
        else if (id && !content && req.method === 'PATCH') library = await images.editSheet(agentId, id, await readJsonBody(req) ?? null);
        else if (id && !content && req.method === 'DELETE') library = await images.removeSheet(agentId, id);
        if (library) sendJson(res, 200, { ok: true, agentId, ...library });
        else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      } else if (!match[2] && ['GET', 'PUT', 'DELETE'].includes(req.method)) {
        const referenceImage = req.method === 'GET' ? await images.get(agentId)
          : req.method === 'DELETE' ? await images.remove(agentId)
          : await images.put(agentId, await readJsonBody(req, { maxBytes: Math.ceil(REFERENCE_IMAGE_MAX_BYTES / 3) * 4 + 2048 }));
        sendJson(res, 200, { ok: true, agentId, referenceImage });
      } else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    } catch (error) {
      const badId = error instanceof URIError;
      sendJson(res, badId ? 400 : error.statusCode || 500, { ok: false, error: badId ? 'agent_reference_image_invalid' : error.statusCode ? classifyModelFailure(error).message : 'agent_reference_image_unavailable', message: classifyModelFailure(error).message });
    }
    return true;
  };
}

/** Mod HTTP remains JSON-only; serve its Core-owned photo bytes at the ordinary
 * authenticated media boundary rather than tunnelling base64 through settings. */
export function createModReferenceImageContentRoute({ store, sendJson }) {
  return async ({ req, res, url }) => {
    const match = /^\/api\/mod-reference-images\/([^/]+)\/([^/]+)\/content$/.exec(url.pathname);
    if (!match) return false;
    try {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method_not_allowed' }); return true; }
      const { image, bytes } = await store().readMod(decodeURIComponent(match[1]), decodeURIComponent(match[2]), url.searchParams.get('id'));
      res.writeHead(200, { 'content-type': image.mimeType, 'content-length': bytes.length,
        ...artifactResponseHeaders({ name: image.fileName, mimeType: image.mimeType }) });
      res.end(bytes);
    } catch (error) {
      const badId = error instanceof URIError;
      sendJson(res, badId ? 400 : error.statusCode || 500, { ok: false, error: badId ? 'mod_reference_image_invalid' : error.statusCode ? classifyModelFailure(error).message : 'mod_reference_image_unavailable', message: classifyModelFailure(error).message });
    }
    return true;
  };
}

/** The operator photo is independent of the small chat identity avatar. */
export function createOperatorReferenceImageRoutes({ store, readJsonBody, sendJson }) {
  return async ({ req, res, url }) => {
    const match = /^\/api\/operator\/reference-image(\/content)?$/.exec(url.pathname);
    if (!match) return false;
    try {
      const images = store();
      if (match[1] && req.method === 'GET') {
        const { image, bytes } = await images.readOperator(url.searchParams.get('id'));
        res.writeHead(200, { 'content-type': image.mimeType, 'content-length': bytes.length,
          ...artifactResponseHeaders({ name: image.fileName, mimeType: image.mimeType }) });
        res.end(bytes);
      } else if (!match[1] && ['GET', 'PUT', 'DELETE'].includes(req.method)) {
        const referenceImage = req.method === 'GET' ? await images.getOperator()
          : req.method === 'DELETE' ? await images.removeOperator()
          : await images.putOperator(await readJsonBody(req, { maxBytes: Math.ceil(REFERENCE_IMAGE_MAX_BYTES / 3) * 4 + 2048 }));
        sendJson(res, 200, { ok: true, referenceImage });
      } else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    } catch (error) {
      sendJson(res, error.statusCode || 500, { ok: false, error: error.statusCode ? (classifyModelFailure(error).message || 'operator_reference_image_unavailable').replace(/^agent_reference_image_/, 'operator_reference_image_') : 'operator_reference_image_unavailable', message: classifyModelFailure(error).message });
    }
    return true;
  };
}
