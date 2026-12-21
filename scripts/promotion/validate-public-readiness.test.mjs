import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validatePublicReadiness } from './validate-public-readiness.mjs';
import { PUBLIC_SKILL_IDS } from './stage-snapshots.mjs';

const names=['Burrow','Node-Goblin','Goblin-Secret-Store','Burrow-Skills','Burrow-Backdoor','Burrow-Tutor','Burrow-Theater','Burrow-Switchboard','Burrow-Menagerie'];
const png=(width,height)=>{ const b=Buffer.alloc(24); Buffer.from('89504e470d0a1a0a','hex').copy(b); b.writeUInt32BE(width,16); b.writeUInt32BE(height,20); return b; };
test('checks public files without imposing hero dimensions or README display widths',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'burrow-public-'));
 try {
  for(const name of names){ await fs.mkdir(path.join(root,name,'docs/assets'),{recursive:true}); await fs.writeFile(path.join(root,name,'docs/assets/hero.png'),png(1536,1024)); await fs.writeFile(path.join(root,name,'README.md'),'<img src="docs/assets/hero.png" width="720" alt="Useful art" />'); await fs.writeFile(path.join(root,name,'LICENSE'),'license text\n'); }
  await fs.writeFile(path.join(root,'Burrow-Skills/PUBLIC_RELEASE.json'),JSON.stringify({releaseDate:'2026.10.30'}));
  for(const id of PUBLIC_SKILL_IDS){ await fs.mkdir(path.join(root,'Burrow-Skills',id),{recursive:true}); await fs.writeFile(path.join(root,'Burrow-Skills',id,'SKILL.md'),`---\nname: ${id}\nversion: 2026.10.30\n---\nBody\n`); }
  const missing = await validatePublicReadiness(root);
  assert.ok(missing.length > 0);
  assert.ok(missing.every(failure => /^(Auditor|Plug-ins|Projeckt MisManagement):/.test(failure)));
  assert.ok(missing.some(failure => /^Auditor: missing or invalid docs\/assets\/hero\.png/.test(failure)));
  assert.ok(missing.some(failure => /^Plug-ins: LICENSE unavailable/.test(failure)));
  for (const [name, width, height] of [['Burrow-Auditor',1672,941],['Burrow-Plug',1448,1086],['Burrow-PM',1448,1086]]) {
   await fs.mkdir(path.join(root,name,'docs/assets'),{recursive:true});
   await fs.writeFile(path.join(root,name,'docs/assets/hero.png'),png(width,height));
   await fs.writeFile(path.join(root,name,'README.md'),'<img src="docs/assets/hero.png" alt="Useful art" />');
   await fs.writeFile(path.join(root,name,'LICENSE'),'license text\n');
  }
  assert.ok(!(await validatePublicReadiness(root)).some(failure=>/hero/.test(failure)));
  await fs.writeFile(path.join(root,'Burrow-Auditor/docs/assets/hero.png'),png(1672,941));
  const skillFile=path.join(root,'Burrow-Skills/burrow-backdoor/SKILL.md');
  const correctSkill=await fs.readFile(skillFile,'utf8');
  for(const wrong of ['2026.10.29.1','2026.10.29','2026.10.30.1']){
   await fs.writeFile(skillFile,correctSkill.replace('version: 2026.10.30',`version: ${wrong}`));
   assert.match((await validatePublicReadiness(root)).join('\n'),/burrow-backdoor version must match Public 2026\.10\.30/);
  }
  await fs.writeFile(skillFile,correctSkill);
  for (const name of [...names, 'Burrow-Auditor', 'Burrow-Plug', 'Burrow-PM']) {
   await fs.writeFile(path.join(root,name,'LICENSE'),'license text\n');
   for (const [width,height] of [[100,100],[2048,512],[512,2048]]) {
    await fs.writeFile(path.join(root,name,'docs/assets/hero.png'),png(width,height));
    for (const displayWidth of ['', ' width="480"', ' width="100%"']) {
     await fs.writeFile(path.join(root,name,'README.md'),`<img src="docs/assets/hero.png"${displayWidth} alt="Useful art" />`);
     const failures = await validatePublicReadiness(root);
     assert.deepEqual(failures.filter(failure => !/^(Auditor|Plug-ins|Projeckt MisManagement):/.test(failure)), []);
     assert.ok(!failures.some(failure => /hero|README/.test(failure)), failures.join('\n'));
    }
   }
  }
  await fs.rm(path.join(root,'Burrow-Menagerie/docs/assets/hero.png'));
  await fs.rm(path.join(root,'Burrow-Menagerie/LICENSE'));
  const menagerieFailures = await validatePublicReadiness(root);
  assert.match(menagerieFailures.join('\n'), /Burrow Menagerie: missing or invalid docs\/assets\/hero.png/);
  assert.match(menagerieFailures.join('\n'), /Burrow Menagerie: LICENSE unavailable/);
  await fs.rm(path.join(root,'Node-Goblin/LICENSE'));
  assert.match((await validatePublicReadiness(root)).join('\n'),/Node Goblin: LICENSE unavailable/);
 } finally { await fs.rm(root,{recursive:true,force:true}); }
});
