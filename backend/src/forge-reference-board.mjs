import { REFERENCE_IMAGE_MAX_BYTES } from './model-adapters/reference-image-capability.mjs';

// Only managed agent defaults can form a board. In particular, attachment
// agentId is the conversation owner, not the subject of the picture.
export function groupReferences(refs) {
  const agents = refs.filter(ref => ref.agentId && !ref.sessionId && !ref.jobId);
  if (new Set(agents.map(ref => ref.agentId)).size < 2) return refs;
  const groups = new Map();
  for (const ref of agents) {
    if (!ref.role) continue;
    if (!groups.has(ref.agentId)) groups.set(ref.agentId, []);
    groups.get(ref.agentId).push(ref);
  }
  return refs.flatMap(ref => {
    const sheets = ref.role && groups.get(ref.agentId);
    if (!sheets || sheets.length < 2) return [ref];
    if (sheets[0] !== ref) return [];
    const primary = sheets.find(sheet => sheet.role === 'look') ?? ref;
    return [{ agentId: ref.agentId, name: ref.name,
      panels: [primary, ...sheets.filter(sheet => sheet !== primary)] }];
  });
}

// Keep the look at left. Pack supporting sheets top to bottom, growing
// columns from their actual dimensions, never stretching them to a grid.
function layout(images) {
  const [look, ...others] = images;
  const target = Math.max(look.height, Math.sqrt(others.reduce((sum, p) => sum + p.width * p.height, 0)));
  const panels = [{ ...look, left: 0, top: 0 }];
  let left = look.width, top = 0, width = left, height = look.height;
  for (const image of others) {
    if (top && top + image.height > target) { left = width; top = 0; }
    panels.push({ ...image, left, top });
    top += image.height;
    width = Math.max(width, left + image.width);
    height = Math.max(height, top);
  }
  return { width, height, panels };
}

async function render(images) {
  const { default: sharp } = await import('sharp');
  const sizes = [];
  for (const { bytes } of images) {
    const metadata = await sharp(bytes).metadata();
    if (!['png','jpeg','webp'].includes(metadata.format) || metadata.pages > 1) throw new Error('agent_reference_image_invalid');
    sizes.push(metadata.autoOrient);
  }
  const { width, height, panels } = layout(sizes);
  // Use the decoder's pixel guard for the combined allocation too.
  if (width * height > sharp().options.input.limitInputPixels) throw new Error('reference_images_too_large');
  const layers = panels.map(({ left, top }, i) => ({
    input: images[i].bytes, autoOrient: true, left, top,
  }));
  const board = sharp({ create: { width, height, channels: 4, background: '#00000000' } }).composite(layers);
  return { bytes: await board.png().toBuffer(), width, height, panels };
}

// Always sample the native canvas. Stop at the smallest scale that keeps
// every panel, even if another board must absorb the remaining excess.
async function fit(board, limit) {
  const { default: sharp } = await import('sharp');
  const { width, height, panels, bytes: original } = board;
  let best = original, side = Math.max(width, height);
  const minimum = Math.ceil(side / Math.min(...panels.map(p => Math.min(p.width, p.height))));
  while (best.length > limit && side > minimum) {
    side = Math.max(minimum, Math.floor(side * Math.sqrt(limit / best.length)));
    const bytes = await sharp(original).resize(side, side, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    if (bytes.length < best.length) best = bytes;
  }
  return { bytes: best, mimeType: 'image/png', name: 'reference-board.png' };
}

export async function composeReferences(groups, refs, sources, budget) {
  const result = [];
  const inputs = new Map(refs.map((ref, i) => [ref, sources[i]]));
  const boards = [];
  for (const group of groups) {
    if (!group.panels) { result.push(inputs.get(group)); continue; }
    const images = group.panels.map(ref => inputs.get(ref));
    const board = await render(images);
    const index = result.length;
    const fitted = await fit(board, REFERENCE_IMAGE_MAX_BYTES);
    if (fitted.bytes.length > REFERENCE_IMAGE_MAX_BYTES) throw new Error('reference_images_too_large');
    result.push(fitted);
    // Don't keep oversized canvases in memory. Rebuild only if necessary.
    boards.push({ index, images, native: fitted.bytes === board.bytes ? board : null,
      reserved: images.reduce((sum, image) => sum + image.bytes.length, 0) });
  }
  let excess = result.reduce((sum, image) => sum + image.bytes.length, 0) - budget;
  // First reclaim expansion beyond each board's source bytes. If some
  // boards cannot shrink that far, redistribute across all flexible boards.
  for (const redistribute of [false, true]) {
    for (const { index, images, native, reserved } of boards) {
      if (excess <= 0) return result;
      const current = result[index].bytes.length;
      const target = Math.max(redistribute ? 0 : reserved, current - excess);
      if (target >= current) continue;
      const candidate = await fit(native ?? await render(images), target);
      if (candidate.bytes.length >= current) continue;
      result[index] = candidate;
      excess -= current - candidate.bytes.length;
    }
  }
  if (excess > 0) throw new Error('reference_images_too_large');
  return result;
}
