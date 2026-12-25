CREATE INDEX app_appointment_reminder_window ON app_documents (
  parent,
  json_extract(data, '$.client.uid'),
  json_extract(data, '$.status'),
  json_extract(data, '$.type'),
  json_extract(data, '$.startAt'),
  path
);

CREATE INDEX IF NOT EXISTS app_support_messages_sequence ON app_documents(parent,json_extract(data,'$.conversationId'),json_extract(data,'$.sequence'),path);
CREATE INDEX IF NOT EXISTS app_support_record_id ON app_documents(parent,json_extract(data,'$.recordType'),json_extract(data,'$.id'),path);
CREATE INDEX IF NOT EXISTS app_support_owner_record_id ON app_documents(parent,json_extract(data,'$.ownerUid'),json_extract(data,'$.recordType'),json_extract(data,'$.id'),path);

CREATE INDEX IF NOT EXISTS app_attendance_history ON app_documents (
  parent,
  json_extract(data, '$.appointmentId'),
  json_extract(data, '$.sequence') DESC,
  path
);

CREATE INDEX IF NOT EXISTS app_client_record_all ON app_documents (
  parent,
  json_extract(data, '$.client.uid'),
  json_extract(data, '$.type'),
  json_extract(data, '$.startAt') DESC,
  json_extract(data, '$.id') ASC,
  path
);

CREATE INDEX IF NOT EXISTS app_client_record_status ON app_documents (
  parent,
  json_extract(data, '$.client.uid'),
  json_extract(data, '$.type'),
  json_extract(data, '$.status'),
  json_extract(data, '$.startAt') DESC,
  json_extract(data, '$.id') ASC,
  path
);

CREATE INDEX IF NOT EXISTS app_waitlist_owner_fifo ON app_documents (
  parent,
  json_extract(data, '$.request.dateKey'),
  json_extract(data, '$.request.createdAt'),
  json_extract(data, '$.request.id'),
  path
);
CREATE INDEX IF NOT EXISTS app_waitlist_owner_review_record ON app_documents (
  parent,
  json_extract(data, '$.waitlistRecordId'),
  document_id,
  path
);

CREATE INDEX IF NOT EXISTS app_waitlist_offers_date ON app_documents (
  parent,
  json_extract(data, '$.dateKey'),
  json_extract(data, '$.createdAt') DESC,
  json_extract(data, '$.id') ASC,
  path
);
CREATE INDEX IF NOT EXISTS app_waitlist_offers_state ON app_documents (
  parent,
  json_extract(data, '$.dateKey'),
  json_extract(data, '$.state'),
  json_extract(data, '$.createdAt') DESC,
  json_extract(data, '$.id') ASC,
  path
);

CREATE INDEX IF NOT EXISTS app_team_member ON app_documents (
  parent, json_extract(data, '$.memberUid'), json_extract(data, '$.businessId'), path
);
CREATE INDEX IF NOT EXISTS app_team_business_status ON app_documents (
  parent, json_extract(data, '$.businessId'), json_extract(data, '$.status'), path
);
CREATE INDEX IF NOT EXISTS app_team_events_sequence ON app_documents (
  parent, json_extract(data, '$.sequence') DESC, path
);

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

CREATE INDEX IF NOT EXISTS app_response_quota_pending ON app_documents (
  parent, json_extract(data, '$.status'), json_extract(data, '$.nextAttemptAt'), document_id, path
);
CREATE INDEX IF NOT EXISTS app_response_quota_discovery ON app_documents (
  parent, json_extract(data, '$.status'), document_id, path
);

CREATE INDEX IF NOT EXISTS app_client_page_ascending ON app_documents(parent,json_extract(data,'$.client.uid'),json_extract(data,'$.type'),json_extract(data,'$.startAt') ASC,json_extract(data,'$.id') ASC,path);
CREATE INDEX IF NOT EXISTS app_client_page_status_ascending ON app_documents(parent,json_extract(data,'$.client.uid'),json_extract(data,'$.type'),json_extract(data,'$.status'),json_extract(data,'$.startAt') ASC,json_extract(data,'$.id') ASC,json_extract(data,'$.endAt') ASC,path);
CREATE INDEX IF NOT EXISTS app_client_page_status_descending ON app_documents(parent,json_extract(data,'$.client.uid'),json_extract(data,'$.type'),json_extract(data,'$.status'),json_extract(data,'$.startAt') DESC,json_extract(data,'$.id') ASC,json_extract(data,'$.endAt') ASC,path);
