import path from 'node:path';

// Artifact bytes are private operator data, never immutable application assets.
export function artifactResponseHeaders({ name = 'artifact', mimeType = '', recordedMimeType = '', download = false } = {}) {
  const extension = path.extname(String(name)).toLowerCase();
  // Recorded upload facts can tighten the serving policy, never relax an
  // active serving type or filename. Do not promote arbitrary MIME into HTTP.
  const types = [mimeType, recordedMimeType].map(value => String(value).split(';')[0].trim().toLowerCase());
  const active = ['.html', '.htm', '.svg', '.xhtml'].includes(extension)
    || types.some(type => ['text/html', 'image/svg+xml', 'application/xhtml+xml'].includes(type));
  const filename = String(name).replace(/["\\\r\n\x00-\x1f\x7f]/g, '_');
  return {
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': `${download || active ? 'attachment' : 'inline'}; filename="${filename}"`,
    ...(active ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
  };
}
