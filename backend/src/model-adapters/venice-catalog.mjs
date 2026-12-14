// Provider labels are editable. Only the official compatible API declares
// Venice's type=all query and model_spec vocabulary.
export function veniceCatalog(baseUrl, apiType = 'openai-responses') {
  if (!['openai-responses', 'openai-chat-completions', 'openai-completions'].includes(apiType)) return false;
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://api.venice.ai' && url.pathname.replace(/\/+$/, '') === '/api/v1'
      && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

// Discovery describes modalities, not a Forge dispatch contract. In particular,
// music and speech both produce audio; neither implies a speech endpoint.
const outputs = new Map([
  ['text', 'text'], ['image', 'image'], ['inpaint', 'image'], ['upscale', 'image'],
  ['video', 'video'], ['music', 'audio'], ['tts', 'audio'],
]);

export function veniceModels(data) {
  return data.flatMap(model => {
    const output = outputs.get(model?.type);
    // Embeddings, decision and transcription endpoints aren't chat or generation models.
    if (!output || typeof model.id !== 'string' || !model.id.trim()) return [];
    const spec = model.model_spec;
    const constraints = spec?.constraints;
    const inputs = new Set(model.type === 'upscale' ? ['image'] : ['text']);
    if (model.type === 'text') {
      if (spec?.capabilities?.supportsVision === true) inputs.add('image');
      if (spec?.capabilities?.supportsAudioInput === true) inputs.add('audio');
      if (spec?.capabilities?.supportsVideoInput === true) inputs.add('video');
    }
    if (model.type === 'inpaint') inputs.add('image');
    if (model.type === 'video') {
      if (constraints?.model_type === 'image-to-video') inputs.add('image');
      if (constraints?.video_input === true) inputs.add('video');
      if (constraints?.audio_input === true) inputs.add('audio');
    }
    return [{ id: model.id, displayName: spec?.name, discoveredInput: [...inputs], discoveredOutput: [output] }];
  });
}

// https://docs.venice.ai/models/happywan and /models/happywan-prime
// Reference and starting-frame models both report model_type=image-to-video.
// Match exact IDs instead of guessing the payload from that coarse label.
export function veniceWorkflow(config) {
  const api = config.api || config.apiType;
  if (!api || !veniceCatalog(config.baseUrl, api)) return null;
  const match = /^happywan-(?:prime-)?((?:text|image|reference)-to-video)$/.exec(config.model);
  if (!match) return null;
  const id = match[1], frame = id === 'image-to-video', reference = id === 'reference-to-video';
  // /video/queue reference_image_urls schema; never use that array for a first frame.
  return { id, minImages: frame || reference ? 1 : 0, maxImages: frame ? 1 : reference ? 50 : 0,
    durationSeconds: { min: 2, max: 45, default: 5 }, resolutions: ['480p', '720p', '1080p'],
    aspectRatios: frame ? [] : ['21:9','16:9','4:3','1:1','3:4','9:16'],
    defaults: { resolution: '720p', ...(frame ? {} : { aspectRatio: '16:9' }) } };
}
