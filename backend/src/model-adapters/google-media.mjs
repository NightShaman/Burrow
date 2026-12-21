import { imageUsage } from './image-usage.mjs';
import { captureObservedUsage } from '../model-usage-recording.mjs';
import { ledgerUsageValues, googleUsageMetadata } from './provider-responsiveness.mjs';
import { providerErrorSecrets, withProviderErrorScope } from '../model-failure.mjs';
import { fetchProviderMedia, providerMediaEnvelopeResult } from './provider-fetch.mjs';
import { randomUUID } from 'node:crypto';
import { googleNativeBase, googleNativeHeaders, googleMediaKind, googleModelId } from './google-native-catalog.mjs';
import { createGoogleLyriaAdapter } from './google-lyria.mjs';
import { mediaBudgets, mediaBytes, decodeMedia } from './generated-media-budgets.mjs';
import { readProviderError } from '../forge-diagnostics.mjs';
import { referenceImageCapability, validatedSourceImages } from './reference-image-capability.mjs';
export function createGoogleMediaAdapter({ config = {}, fetchImpl = fetch, idFactory = randomUUID } = {}) {
  const kind = googleMediaKind(config);
  if (kind === 'audio') {
    const adapter = createGoogleLyriaAdapter({ config, fetchImpl, idFactory });
    return { ...adapter, async complete(options = {}) {
      if (options.sourceImages !== undefined) throw new Error('agent_reference_image_unsupported');
      return adapter.complete(options);
    } };
  }
  if (kind !== 'image') throw new Error('google_media_contract_unsupported');
  if (config.supportedGenerationMethods && !config.supportedGenerationMethods.includes('generateContent')) throw new Error('google_media_method_unsupported');
  const base = googleNativeBase(config), headers = googleNativeHeaders(config), model = googleModelId(config.model), budgets = mediaBudgets(config);
  return { provider:'google', api:'google-generative-language', model, outputKind:kind,
    async complete({ prompt, signal, sourceImages: inputImages } = {}) {
      return withProviderErrorScope(providerErrorSecrets(config, headers), async () => {
      const sourceImages = validatedSourceImages(inputImages);
      if (sourceImages && !referenceImageCapability(config).available) throw new Error('agent_reference_image_unsupported');
      const parts = [{ text:String(prompt || '') }, ...(sourceImages || []).map(({ bytes, mimeType }) => ({ inlineData: { mimeType, data: bytes.toString('base64') } }))];
      const requestId=idFactory();
      const response=await fetchProviderMedia(fetchImpl, `${base}/models/${encodeURIComponent(model)}:generateContent`, { method:'POST', headers, body:JSON.stringify({ contents:[{ role:'user', parts }], generationConfig:{ responseModalities:['TEXT','IMAGE'] } }), ...(signal ? {signal} : {}) });
      if (!response.ok) { const details=await readProviderError(response,providerErrorSecrets(config, headers)); return {ok:false,status:response.status,error:details.message,errorDetails:details,modelFailure:details.modelFailure,outputArtifacts:[]}; }
      const data=JSON.parse((await mediaBytes(response,budgets.metadata)).toString('utf8'));
      await captureObservedUsage(googleUsageMetadata(data?.usageMetadata),{provider:'google',api:'google-generative-language'}, imageUsage(data?.usageMetadata,true));
      const failure = providerMediaEnvelopeResult(data, { requestId, provider: 'google', api: 'google-generative-language', model, status: response.status });
      if (failure) return failure;
      const outputArtifacts=[]; let total=0;
      for (const part of data.candidates?.[0]?.content?.parts || []) {
        if (!part.inlineData) continue;
        const {mimeType,data:encoded}=part.inlineData;
        const extension={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[mimeType];
        if (!extension || typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('google_image_payload_unsupported');
        if (outputArtifacts.length >= budgets.count) throw new Error('generated_media_artifact_count_exceeded');
        const bytes=decodeMedia(encoded,Math.min(budgets.asset,budgets.total-total)); total+=bytes.length;
        outputArtifacts.push({kind:'image',name:`google-${requestId}-${outputArtifacts.length}.${extension}`,mimeType,sizeBytes:bytes.length,source:{bytes}});
      }
      return {ok:outputArtifacts.length>0,requestId,provider:'google',api:'google-generative-language',model,status:response.status,usage:googleUsageMetadata(data.usageMetadata),normalizedUsage:ledgerUsageValues(googleUsageMetadata(data.usageMetadata)),outputArtifacts,error:outputArtifacts.length ? null : 'google_returned_no_image'};
      });
    } };
}
