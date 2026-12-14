// Only the private admission/attempt payload needs the original image bytes.
// Visible history and historical prompt references use the stable IDs.
export function imageReference(item) {
  if (!/^image\//i.test(item?.type || item?.mimeType) && !/^data:image\//i.test(item?.content)) return item;
  const { content, ...metadata } = item;
  return metadata;
}

// Old scoped sessions can predate metadata-only writes. Do not rewrite original
// evidence or change how ordinary chat sessions are read.
export function scopedHistoryEntry(agentId, entry) {
  if (!agentId.startsWith('mod-fiction:') || entry?.visibility !== 'chat' || !Array.isArray(entry.metadata?.attachments)) return entry;
  return {...entry, metadata:{...entry.metadata, attachments:entry.metadata.attachments.map(imageReference)}};
}
