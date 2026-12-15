// Forge owns this metadata-only retained projection. Conversation/task archives
// have different identities and cascade policies and must not own Forge runs.
export const POSTGRES_FORGE_ARCHIVE_SQL = `
CREATE TABLE forge_archive (
 id TEXT PRIMARY KEY, record JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX forge_archive_created ON forge_archive(created_at DESC,id DESC);
CREATE FUNCTION burrow_forge_archive_record(job jsonb, agent text) RETURNS jsonb
LANGUAGE SQL IMMUTABLE AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object(
 'id',job->>'id','jobId',job->>'id','connectionId',job->>'connectionId',
 'modelId',job->>'modelId','kind',job->>'kind','mode',job->>'mode',
 'prompt',job->>'prompt','status',job->>'status','createdAt',job->>'createdAt',
 'updatedAt',job->>'updatedAt','agentId',COALESCE(job->>'agentId',NULLIF(agent,'__operator__')),
 'error',job->>'error','calls',COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
   'connectionId',c->>'connectionId','modelId',c->>'modelId','startedAt',c->>'startedAt',
   'completedAt',c->>'completedAt','status',c->>'status')))
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(job->'calls')='array' THEN job->'calls' ELSE '[]'::jsonb END) c),'[]'::jsonb),
 'outcome',jsonb_build_object('status',job->>'status','error',job->>'error',
 'artifactCount',jsonb_array_length(COALESCE(job->'artifacts','[]'::jsonb)))));
$$;
CREATE FUNCTION burrow_forge_archive_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
   IF OLD.status NOT IN ('succeeded','failed','interrupted') OR OLD.status IS NULL THEN
     RAISE EXCEPTION 'forge_job_active';
   END IF;
   UPDATE forge_archive SET record=record || jsonb_build_object('deletedAt',CURRENT_TIMESTAMP),
     updated_at=CURRENT_TIMESTAMP WHERE id=OLD.id;
   IF NOT FOUND THEN RAISE EXCEPTION 'forge_archive_missing'; END IF;
   RETURN OLD;
 END IF;
 INSERT INTO forge_archive(id,record,created_at,updated_at)
 VALUES(NEW.id,burrow_forge_archive_record(NEW.record,NEW.agent_id),NEW.created_at,NEW.updated_at)
 ON CONFLICT(id) DO UPDATE SET record=EXCLUDED.record,updated_at=EXCLUDED.updated_at;
 RETURN NEW;
END $$;
INSERT INTO forge_archive(id,record,created_at,updated_at)
 SELECT id,burrow_forge_archive_record(record,agent_id),created_at,updated_at FROM forge_jobs;
CREATE TRIGGER forge_archive_write AFTER INSERT OR UPDATE ON forge_jobs
 FOR EACH ROW EXECUTE FUNCTION burrow_forge_archive_write();
CREATE TRIGGER forge_archive_delete BEFORE DELETE ON forge_jobs
 FOR EACH ROW EXECUTE FUNCTION burrow_forge_archive_write();
-- Claims intentionally outlive jobs: deletion must never enable paid replay.
ALTER TABLE forge_idempotency_claims DROP CONSTRAINT forge_idempotency_claims_first_job_id_fkey;
`;

// Keep migration 71 byte-identical. Only project admitted, public input fields;
// attachment IDs are storage paths and private Mod references are opaque.
export const POSTGRES_FORGE_INPUTS_SQL = `
CREATE FUNCTION burrow_forge_inputs(job jsonb) RETURNS jsonb LANGUAGE SQL IMMUTABLE AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object(
   'implicitSelection', CASE WHEN jsonb_typeof(job->'implicitSelection')='boolean' THEN job->'implicitSelection' END,
   'imageOptions', (SELECT jsonb_object_agg(key,value) FROM jsonb_each(CASE WHEN jsonb_typeof(job->'imageOptions')='object' THEN job->'imageOptions' ELSE '{}' END)
     WHERE key IN ('outputFormat','size','frameCount','frameDurationMs') AND jsonb_typeof(value) IN ('string','number')),
   'videoOptions', (SELECT jsonb_object_agg(key,value) FROM jsonb_each(CASE WHEN jsonb_typeof(job->'videoOptions')='object' THEN job->'videoOptions' ELSE '{}' END)
     WHERE key IN ('workflow','resolution','aspectRatio','durationSeconds') AND jsonb_typeof(value) IN ('string','number')),
   'references', COALESCE((SELECT jsonb_agg(CASE
     WHEN ref ? 'key' OR kind='private' THEN jsonb_build_object('kind','private')
     ELSE jsonb_build_object('kind',kind,'name',ref->>'name','fileName',ref->>'fileName',
       'sha256',CASE WHEN ref->>'sha256' ~ '^[0-9a-f]{64}$' THEN ref->>'sha256' END,
       'id',CASE WHEN kind IN ('portrait','sheet','operator') THEN ref->>'id' END,
       'agentId',CASE WHEN kind IN ('portrait','sheet') THEN ref->>'agentId' END,
       'role',ref->>'role','customRole',ref->>'customRole',
       'jobId',ref->>'jobId','artifactId',ref->>'artifactId') END ORDER BY pos)
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(job->'referenceImages')='array' THEN job->'referenceImages'
       WHEN jsonb_typeof(job->'referenceImage')='object' THEN jsonb_build_array(job->'referenceImage') ELSE '[]' END)
       WITH ORDINALITY AS refs(ref,pos), LATERAL (SELECT CASE
       WHEN ref ? 'jobId' THEN 'artifact' WHEN ref ? 'sessionId' THEN 'chat'
       WHEN ref ? 'operatorId' THEN 'operator' WHEN ref ? 'role' AND ref->>'role' IS NOT NULL THEN 'sheet'
       WHEN ref ? 'agentId' THEN 'portrait' ELSE 'private' END AS kind) source), '[]'::jsonb)))
$$;
ALTER FUNCTION burrow_forge_archive_record(jsonb,text) RENAME TO burrow_forge_archive_base;
CREATE FUNCTION burrow_forge_archive_record(job jsonb,agent text) RETURNS jsonb LANGUAGE SQL IMMUTABLE AS $$
 SELECT burrow_forge_archive_base(job,agent) || jsonb_build_object('inputs',burrow_forge_inputs(job))
$$;
UPDATE forge_archive a SET record=a.record || jsonb_build_object('inputs',burrow_forge_inputs(j.record))
 FROM forge_jobs j WHERE j.id=a.id;
`;
