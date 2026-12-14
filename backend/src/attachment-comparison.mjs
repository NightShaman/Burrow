// Earlier admissions materialized this default. Preserve comparison semantics
// without writing an inferred label into new upload metadata.
export function comparableAttachments(items = []) {
  return items.map(item => item.encoding ? item : { ...item, encoding: 'utf8' });
}
