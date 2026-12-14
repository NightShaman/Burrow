import { readProviderErrorBody, sanitizeDiagnostic, providerErrorByteBudget } from '../forge-diagnostics.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { operationalBudget } from '../operational-budget.mjs';
import { markProviderTransportError } from '../model-failure.mjs';
import { mediaBudgets, mediaBytes } from './generated-media-budgets.mjs';
import { fetchProviderMedia } from './provider-fetch.mjs';
import { validatedSourceImages } from './reference-image-capability.mjs';
import { forgeMediaContract } from './forge-media-contract.mjs';
import { validateVideoRequest } from './video-generation-options.mjs';

// https://docs.venice.ai/guides/media/video-generation
const base = 'https://api.venice.ai/api/v1/video';
function downloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { /* reject without echoing the signed input */ }
  if (url?.origin !== 'https://private-share.venice.ai' || !url.pathname.startsWith('/v1/share/read/')
    || url.username || url.password || url.hash) throw new Error('venice_video_download_url_invalid');
  return url.href;
}
const mime = response => response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();

export function createVeniceVideoAdapter({ config = {}, fetchImpl = globalThis.fetch, idFactory = randomUUID,
  timeoutMs = config.timeoutMs ?? operationalBudget('BURROW_VIDEO_TIMEOUT_MS', 600_000, { max: 2_147_483_647 }), pollIntervalMs = 5000 } = {}) {
  if (typeof fetchImpl !== 'function' || forgeMediaContract(config)?.id !== 'venice-video') throw new Error('venice_video_contract_unsupported');
  const token = config.auth?.token || config.auth?.apiKey || config.apiKey;
  if (typeof token !== 'string' || !token.trim()) throw new Error('venice_video_api_key_required');
  if (![timeoutMs, pollIntervalMs].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) || !timeoutMs) throw new Error('venice_video_timeout_invalid');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const model = config.model, provider = 'venice', api = 'venice-video', budgets = mediaBudgets(config);
  return { model, provider, api, outputKind: 'video', url: `${base}/queue`,
    async complete({ prompt, signal: caller, sourceImages, videoOptions = config.forgeVideoOptions } = {}) {
      caller?.throwIfAborted();
      if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('forge_request_invalid');
      const images = validatedSourceImages(sourceImages) ?? [];
      const workflow = validateVideoRequest(config, videoOptions, images.length);
      const urls = images.map(({ bytes, mimeType }) => `data:${mimeType};base64,${bytes.toString('base64')}`);
      const request = { model, prompt, duration: `${videoOptions?.durationSeconds ?? workflow.durationSeconds.default}s`,
        resolution: videoOptions?.resolution ?? workflow.defaults.resolution,
        aspect_ratio: videoOptions?.aspectRatio ?? workflow.defaults.aspectRatio,
        ...(workflow.id === 'image-to-video' ? { image_url: urls[0] } : {}),
        ...(workflow.id === 'reference-to-video' ? { reference_image_urls: urls } : {}) };
      const fields = { requestId: idFactory(), provider, api, model };
      function failure(response, error, payload, overflow) {
        // Only expose complete diagnostic fields, never raw envelopes or partial secrets.
        const raw = payload?.error?.message ?? payload?.message ?? payload?.error;
        const message = typeof raw === 'string' && raw && !overflow ? sanitizeDiagnostic(raw
          .replace(/(?:https?:)?\/\/private-share\.venice\.ai\b\S*|\/v1\/share\/read\/\S*|data:image\/\S+/gi, '[redacted]')
          .replace(/\0/g, ''), [token, ...urls.map(url => url.split(',')[1])]) : undefined;
        const identifier = value => {
          if (Number.isSafeInteger(value)) return String(value);
          if (typeof value === 'string' && /^[a-zA-Z0-9_.:-]+$/.test(value) && !value.includes(token)
            && !urls.some(url => value.includes(url.split(',')[1]))) return value;
        };
        const code = identifier(payload?.error?.code ?? payload?.code);
        const requestId = [response.headers.get('x-request-id'), response.headers.get('x-venice-request-id'),
          payload?.request_id, payload?.requestId, payload?.error?.request_id, payload?.error?.requestId].map(identifier).find(Boolean);
        return { ...fields, status: response.status, ok: false, outputArtifacts: [], error,
          errorDetails: { httpStatus: response.status, ...overflow, ...(message && { message }), ...(code && { code }), ...(requestId && { requestId }) } };
      }
      const controller = new AbortController();
      const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
      const timer = setTimeout(() => controller.abort(new DOMException('venice_video_timeout', 'TimeoutError')), timeoutMs);
      async function bounded(operation) {
        signal.throwIfAborted();
        let abort;
        const cancelled = new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
        try { return await Promise.race([cancelled, operation()]); }
        finally { signal.removeEventListener('abort', abort); }
      }
      async function fetchStep(step, body, signedUrl) {
        const init = { redirect: 'manual', signal, ...(step === 'download' ? { method: 'GET' }
          : { method: 'POST', headers, body: JSON.stringify(body) }) };
        const target = step === 'download' ? downloadUrl(signedUrl) : `${base}/${step}`;
        try { return await bounded(() => fetchProviderMedia(fetchImpl, target, init)); }
        catch {
          signal.throwIfAborted();
          throw markProviderTransportError(new Error(`venice_video_${step}_failed`), { stage: 'fetch' });
        }
      }
      async function rejectResponse(response, step) {
        const error = `venice_video_${step}_http_${response.status}`;
        const body = await bounded(() => readProviderErrorBody(response)).catch(() => signal.throwIfAborted());
        if (!body) return failure(response, error);
        if (body.truncated) return failure(response, error, null, {
          truncated: true, observedBytes: body.observedBytes, maxBytes: body.limit });
        let payload;
        try { payload = JSON.parse(body.decoded); }
        catch { if (mime(response) === 'text/plain') payload = { message: body.decoded }; }
        return failure(response, error, payload);
      }
      async function read(response, limit) {
        try { return await bounded(() => mediaBytes(response, limit)); }
        catch { signal.throwIfAborted(); throw new Error('venice_video_read_failed'); }
      }
      async function json(response, step) {
        // Even HTTP 200 can carry a logical error; classification requires the
        // complete JSON envelope. Bound the stream before attempting to parse.
        const maxBytes = Math.min(providerErrorByteBudget(), budgets.metadata);
        const body = await bounded(() => readProviderErrorBody(response, maxBytes)).catch(() => {
          signal.throwIfAborted();
          throw new Error('venice_video_read_failed');
        });
        if (body.truncated) return { failed: failure(response, `venice_video_${step}_overflow`, null,
          { truncated: true, observedBytes: body.observedBytes, maxBytes }) };
        try { return { payload: JSON.parse(body.decoded) }; }
        catch { return { failed: failure(response, 'venice_video_json_invalid') }; }
      }
      try {
        // One billable submit. Never resubmit on timeout, malformed status or failed retrieval.
        const submitted = await fetchStep('queue', request);
        if (!submitted.ok || mime(submitted) !== 'application/json') return await rejectResponse(submitted, 'queue');
        const { payload: queue, failed } = await json(submitted, 'queue');
        if (failed) return failed;
        if (typeof queue?.queue_id !== 'string' || !queue.queue_id.trim() || queue.error || (queue.model && queue.model !== model)) {
          return failure(submitted, 'venice_video_queue_invalid', queue);
        }
        let response;
        for (;;) {
          await delay(pollIntervalMs, undefined, { signal });
          response = await fetchStep('retrieve', { model, queue_id: queue.queue_id });
          if (response.status !== 200) return await rejectResponse(response, 'retrieve');
          if (mime(response) !== 'application/json') break;
          const { payload: result, failed: retrieveFailure } = await json(response, 'retrieve');
          if (retrieveFailure) return retrieveFailure;
          if (result?.error || (result?.queue_id && result.queue_id !== queue.queue_id)) return failure(response, 'venice_video_retrieve_invalid', result);
          if (result?.status === 'PROCESSING') continue;
          if (result?.status !== 'COMPLETED') return failure(response, 'venice_video_status_invalid', result);
          response = await fetchStep('download', null, queue.download_url);
          break;
        }
        if (response.status !== 200 || !['video/mp4', 'application/octet-stream'].includes(mime(response))) return await rejectResponse(response, 'media');
        const bytes = await read(response, Math.min(budgets.asset, budgets.total));
        if (bytes.length < 12 || bytes.toString('latin1', 4, 8) !== 'ftyp') return failure(response, 'venice_video_not_mp4');
        return { ...fields, ok: true, status: response.status, outputArtifacts: [{ kind: 'video', name: `venice-${fields.requestId}.mp4`,
          mimeType: 'video/mp4', sizeBytes: bytes.length, source: { bytes } }] };
      } finally { clearTimeout(timer); }
    },
  };
}
