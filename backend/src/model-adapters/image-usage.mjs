// Numeric subsets only. Never infer an image count from the presence of an
// artifact. Google candidate counts exclude thoughts; input includes cache.
const count = n => Number.isSafeInteger(n) && n >= 0;
function split(details, total) {
  if (!count(total) || !count(details?.image_tokens) || details.image_tokens > total) return null;
  if (Object.hasOwn(details,'text_tokens') && (!count(details.text_tokens) || details.text_tokens !== total - details.image_tokens)) return null;
  return details.image_tokens;
}
function modalities(rows, total) {
  if (!count(total) || !Array.isArray(rows) || !rows.length) return null;
  const parts = new Map();
  for (const row of rows) {
    if (!['IMAGE','TEXT'].includes(row?.modality) || parts.has(row.modality) || !count(row.tokenCount)) return null;
    parts.set(row.modality,row.tokenCount);
  }
  const image = parts.get('IMAGE') ?? 0;
  return image + (parts.get('TEXT') ?? 0) === total ? image : null;
}
export function imageUsage(usage, google = false) {
  const details = usage?.input_tokens_details;
  const input = google ? usage?.promptTokenCount : usage?.input_tokens;
  const cached = google ? usage?.cachedContentTokenCount : details?.cached_tokens;
  const imageInput = google ? modalities(usage?.promptTokensDetails,input) : split(details,input);
  const imageOutput = google ? modalities(usage?.candidatesTokensDetails,usage?.candidatesTokenCount)
    : split(usage?.output_tokens_details,usage?.output_tokens);
  const cache = google ? modalities(usage?.cacheTokensDetails,cached) : split(details?.cached_tokens_details,cached);
  const imageCached = cache !== null && imageInput !== null && cache <= imageInput && cached - cache <= input - imageInput ? cache : null;
  return {imageInput,imageOutput,imageCached};
}
