-- Additive query indexes for external appointment reminder jobs; preserves app_documents and 100-write cap.
CREATE INDEX IF NOT EXISTS app_external_reminder_jobs_attempt ON app_documents (
  parent,
  json_extract(data, '$.state'),
  json_extract(data, '$.nextAttemptAt'),
  path
);
CREATE INDEX IF NOT EXISTS app_external_reminder_jobs_lease ON app_documents (
  parent,
  json_extract(data, '$.state'),
  json_extract(data, '$.leaseExpiresAt'),
  path
);
CREATE INDEX IF NOT EXISTS app_external_reminder_jobs_check ON app_documents (
  parent,
  json_extract(data, '$.state'),
  json_extract(data, '$.nextCheckAt'),
  path
);
CREATE INDEX IF NOT EXISTS app_external_reminder_jobs_payload_purge ON app_documents (
  parent,
  json_extract(data, '$.payloadPurgeAt'),
  path
);
CREATE INDEX IF NOT EXISTS app_external_reminder_jobs_purge ON app_documents (
  parent,
  json_extract(data, '$.purgeAt'),
  path
);
