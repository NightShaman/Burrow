import { forgeMediaContract } from './forge-media-contract.mjs';

const STILL_SIZES = ['auto', '1024x1024', '1536x1024', '1024x1536'];
// Convenient frame presets; unpublished aggregate GIF budgets remain provider-owned.
const GIF_SIZES = ['auto', '640x640', '768x512', '512x768'];
export const IMAGE_MAX_PIXELS = 8_294_400;
export const IMAGE_MIN_PIXELS = 655_360;
export const IMAGE_MAX_EDGE = 3840;
// Only local guidance may cross the error boundary; never echo arbitrary input or provider messages.
const validationMessages = new WeakMap();
export const imageValidationMessage = error => validationMessages.get(error);
function invalid(message) {
  const error = Object.assign(new Error('forge_request_invalid'), { statusCode: 400 });
  if (message) validationMessages.set(error, message);
  throw error;
}
const unsupported = () => { throw Object.assign(new Error('generation_options_unsupported'), { statusCode: 400 }); };

/** The compatible API defines the wire; saved model outputs define support.
 * Neither operator-owned connection labels nor model/deployment IDs are gates. */
export function imageOptionsCapability(config = {}) {
  if (forgeMediaContract(config)?.id !== 'openai-image') return null;
  const outputs = config.capabilities?.outputs ?? config.acceptedOutput;
  if (!Array.isArray(outputs)) return null;
  const image = outputs.includes('image');
  const gif = outputs.includes('gif');
  if (!image && !gif) return null;
  const outputFormats = [...(image ? ['png', 'jpeg', 'webp'] : []), ...(gif ? ['gif'] : [])];
  return { outputFormats,
    sizes: image && gif ? ['auto'] : [...(gif ? GIF_SIZES : STILL_SIZES)],
    sizesByFormat: Object.fromEntries(outputFormats.map(format => [format, [...(format === 'gif' ? GIF_SIZES : STILL_SIZES)]])),
    ...(gif ? { frameCount: { min: 2, max: 16, default: 9 }, frameDurationMs: { min: 20, max: 2000, step: 10, default: 200 } } : {}) };
}

function dimensions(size, gif = false) {
  if (size === 'auto') return;
  if (typeof size !== 'string' || !/^[1-9]\d*x[1-9]\d*$/.test(size)) invalid('imageOptions.size must be auto or WIDTHxHEIGHT using positive integers.');
  const [width, height] = size.split('x').map(Number);
  const pixels = width * height;
  // GIF documentation guarantees positive multiples of 16, but does not publish
  // a numeric aggregate frame budget. Do not invent one from still-image limits.
  // The provider owns model-specific GIF edge/aspect/pixel-budget rejection.
  if (![width, height, pixels].every(Number.isSafeInteger) || width % 16 || height % 16) invalid('imageOptions.size requires safe integer dimensions and pixel count, with both dimensions divisible by 16.');
  if (gif) return;
  if (Math.max(width, height) > IMAGE_MAX_EDGE) invalid(`imageOptions.size exceeds the still-image edge limit of ${IMAGE_MAX_EDGE}.`);
  if (Math.max(width, height) > 3 * Math.min(width, height)) invalid('imageOptions.size exceeds the still-image aspect ratio limit of 3:1.');
  if (pixels > IMAGE_MAX_PIXELS || pixels < IMAGE_MIN_PIXELS)
    invalid(`imageOptions.size has ${pixels} pixels. Still images require ${IMAGE_MIN_PIXELS}–${IMAGE_MAX_PIXELS} pixels. Use auto or a still preset from sizesByFormat.`);
}

/** Canonical public job identity. Null/omitted means the legacy provider config
 * remains untouched; an explicit object must name its intended output format.
 * validateSupport=false is only for replay comparison before admission. */
export function normalizeImageOptions(value, { config, mode = 'image', validateSupport = true } = {}) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['outputFormat', 'frameCount', 'frameDurationMs', 'size'].includes(key)) ||
      !['png', 'jpeg', 'webp', 'gif'].includes(value.outputFormat)) invalid('Check imageOptions fields and specify outputFormat: png, jpeg, webp or gif.');
  if (mode !== 'image') unsupported();
  const gif = value.outputFormat === 'gif';
  const capability = validateSupport ? imageOptionsCapability(config) : null;
  if (validateSupport && !capability?.outputFormats.includes(value.outputFormat)) unsupported();
  if (!gif && ('frameCount' in value || 'frameDurationMs' in value)) invalid('frameCount and frameDurationMs are GIF-only controls.');
  if (gif) {
    const frameCount = value.frameCount === undefined ? 9 : value.frameCount;
    const delay = value.frameDurationMs === undefined ? 200 : value.frameDurationMs;
    if (!Number.isInteger(frameCount) || frameCount < 2 || frameCount > 16 ||
        !Number.isInteger(delay) || delay < 20 || delay > 2000) invalid('GIF frameCount must be an integer from 2 to 16 and frameDurationMs an integer from 20 to 2000.');
    const size = value.size === undefined ? 'auto' : value.size;
    dimensions(size, true);
    return { outputFormat: 'gif', frameCount, frameDurationMs: Math.round(delay / 10) * 10, size };
  }
  const size = value.size === undefined ? 'auto' : value.size;
  dimensions(size);
  return { outputFormat: value.outputFormat, size };
}

/** Overlay only owned options; never mutate a saved connection or carry still
 * controls into an animation request. Forge requests one animation per job. */
export function withImageOptions(config, imageOptions) {
  if (imageOptions == null) return config;
  const effective = normalizeImageOptions(imageOptions, { config });
  const options = { ...(config.generatedArtifactOptions || {}), output_format: effective.outputFormat, size: effective.size };
  delete options.frame_count;
  delete options.frame_duration_ms;
  if (effective.outputFormat === 'gif') {
    for (const key of ['output_compression', 'compression', 'mask', 'markup', 'stream', 'partial_images', 'response_format', 'background']) delete options[key];
    options.n = 1;
    options.frame_count = effective.frameCount;
    options.frame_duration_ms = effective.frameDurationMs;
  }
  return { ...config, generatedArtifactOptions: options };
}

/** Adapter boundary for configured snake-case options, independently of Forge.
 * The adapter may retain other supported fields after its own allowlist. */
export function validateImageGenerationOptions(config, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid();
  const copy = { ...options };
  const hasFrames = 'frame_count' in copy || 'frame_duration_ms' in copy;
  if (copy.output_format !== 'gif') {
    if (hasFrames) invalid();
    return copy;
  }
  const effective = normalizeImageOptions({ outputFormat: 'gif',
    ...('frame_count' in copy ? { frameCount: copy.frame_count } : {}),
    ...('frame_duration_ms' in copy ? { frameDurationMs: copy.frame_duration_ms } : {}),
    ...('size' in copy ? { size: copy.size } : {}) }, { config });
  const count = copy.n === undefined ? 1 : copy.n;
  if (!Number.isInteger(count) || count < 1 || count > 10) invalid();
  const clean = withImageOptions({ ...config, generatedArtifactOptions: copy }, effective).generatedArtifactOptions;
  clean.n = count;
  return clean;
}
