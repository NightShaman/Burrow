// The encoded parent and a delimiter make exact descendant selection safe
// even when names contain SQL wildcards or share prefixes.
export const childTracePrefix = locator => `child:${JSON.stringify(locator)}:`;

const evidenceTables = ['subagent_documents','subagent_history','subagent_chunks'];
export async function childTraceBytes(client,locator) {
  const sums = evidenceTables.map(table=>`SELECT sum(octet_length(${table==='subagent_chunks'?'content':'body::text'})) AS bytes
    FROM ${table} WHERE starts_with(child_id,$1)`);
  const {rows} = await client.query(`SELECT coalesce(sum(bytes),0) AS total FROM (${sums.join(' UNION ALL ')}) t`,[childTracePrefix(locator)]);
  return Number(rows[0].total);
}
export async function deleteChildTraces(client,locator) {
  for (const table of evidenceTables) await client.query(`DELETE FROM ${table} WHERE starts_with(child_id,$1)`,[childTracePrefix(locator)]);
}
