import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';



// One atomic checkpoint per scope. Directory names, not possibly repeated
// embedded IDs, are the identity used by Proof cursors.
export async function importWorkItems(client, scope, root) {
  if ((await client.query('SELECT 1 FROM runtime_work_item_imports WHERE scope=$1',[scope])).rowCount) return;
  let count = 0;
  for (const historical of [false,true]) {
    const dir = path.join(root, historical ? 'sessions/_work-items' : 'work-items');
    let entries;
    try { entries = await fs.readdir(dir,{withFileTypes:true}); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir,entry.name,'work-item.json');
      let stat;
      try { stat = await fs.lstat(file); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile()) throw new Error(`unexpected_work_item_type: ${file}`);
      const raw = await fs.readFile(file,'utf8');
      const value = JSON.parse(raw);
      const inserted = await client.query(`INSERT INTO runtime_work_items(scope,name,historical,body)
        VALUES($1,$2,$3,$4) RETURNING body`,[scope,entry.name,historical,raw]);
      assert.deepStrictEqual(inserted.rows[0].body,value,`work_item_verification_failed: ${file}`);
      count++;
    }
  }
  await client.query('INSERT INTO runtime_work_item_imports(scope,documents) VALUES($1,$2)',[scope,count]);
}

export function workItemQueries(query, lock) {
  return {
    lock,
    async put(name,item) {
      await query(`INSERT INTO runtime_work_items(scope,name,body) VALUES($1,$2,$3)
        ON CONFLICT(scope,historical,name) DO UPDATE SET body=excluded.body`,name,JSON.stringify(item));
    },
    async get(name,historical=false) {
      return (await query(`SELECT body FROM runtime_work_items WHERE scope=$1 AND name=$2
        AND historical=$3`,name,historical)).rows[0]?.body ?? null;
    },
    async names() {
      const { rows } = await query('SELECT name,historical FROM runtime_work_items WHERE scope=$1');
      // Historical Proof preferred sessions/_work-items. Keep its cursor key
      // and disambiguate a same-named current record without changing its ID.
      const legacy = new Set(rows.filter(row => row.historical).map(row => row.name));
      return rows.map(row => ({ ...row, key: !row.historical && legacy.has(row.name) ? `${row.name}\0current` : row.name }));
    },
    async list() {
      return (await query(`SELECT body FROM runtime_work_items WHERE scope=$1 AND NOT historical ORDER BY name`)).rows.map(row=>row.body);
    },
  };
}
