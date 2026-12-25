import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudflare = fileURLToPath(new URL('../cloudflare/', import.meta.url));
const configPath = join(cloudflare, 'wrangler.agendia-api.jsonc');
const require = createRequire(join(cloudflare, 'package.json'));
const markerPath = 'serverSettings/bookingAdmissionProtocol';

export function assertAgendiaStorage(config) {
  const [db] = config.d1_databases ?? [];
  const [files] = config.r2_buckets ?? [];
  if (config.name !== 'agendia-api'
    || config.d1_databases?.length !== 1 || db?.binding !== 'AGENDIA_DB'
    || db.database_name !== 'agendia-data' || db.migrations_dir !== 'migrations-agendia'
    || db.remote || db.preview_database_id
    || config.r2_buckets?.length !== 1 || files?.binding !== 'AGENDIA_FILES'
    || files.bucket_name !== 'agendia-files' || files.remote || files.preview_bucket_name) {
    throw new Error('AGENDIA_STORAGE_SCOPE');
  }
}

const commit = (expectedRevision, writes) => ({ action: 'commit', requestId: randomUUID(), expectedRevision, writes });
const read = path => ({ action: 'read', read: { kind: 'document', path } });

async function bootstrap(db, execute, introducedBySha) {
  const { bookingAdmissionProtocolSchema } = await import(new URL('../src/lib/booking-admission-release.ts', import.meta.url).href);
  const { revision, documents } = await execute(read(markerPath));
  if (documents.length) {
    bookingAdmissionProtocolSchema.parse(documents[0].data);
    assert.ok(revision >= 1, 'AGENDIA_INVALID_MARKER_REVISION');
    return { initialized: false, revision };
  }

  // Never infer a migration cutoff for an existing deployment.
  const { occupied } = await db.prepare(
    'SELECT EXISTS(SELECT 1 FROM app_documents) OR EXISTS(SELECT 1 FROM app_commits) AS occupied',
  ).first();
  if (revision !== 0 || occupied) throw new Error('AGENDIA_NONEMPTY_WITHOUT_MARKER');
  const data = bookingAdmissionProtocolSchema.parse({ version: 1, minimumReader: 2, introducedBySha });
  const result = await execute(commit(0, [{ op: 'create', path: markerPath, data }]));
  assert.deepEqual((await execute(read(markerPath))).documents, [{ path: markerPath, data }]);
  return { initialized: true, revision: result.revision };
}

const quotaPath = 'serverSettings/responseQuotaProtocol';
const evidenceDirectory = join(cloudflare, '.wrangler', 'agendia-evidence');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const evidencePath = digest => join(evidenceDirectory, `response-quota-${digest}.json`);

async function bootstrapQuota(db, execute, sourceSha, persistent) {
  const { quotaProtocolSchema } = await import(new URL('../shared/response-quota-records.ts', import.meta.url).href);
  const { revision, documents } = await execute(read(quotaPath));
  if (documents.length) {
    const { reviewArtifactSha256 } = quotaProtocolSchema.parse(documents[0].data);
    if (persistent) assert.equal(sha256(readFileSync(evidencePath(reviewArtifactSha256))), reviewArtifactSha256);
    return { quotaInitialized: false, revision, reviewArtifactSha256 };
  }

  // Only a new, local database with the initial booking marker may opt in.
  const counts = await db.prepare(`SELECT (SELECT COUNT(*) FROM app_documents) AS documents,
    (SELECT COUNT(*) FROM app_commits) AS commits, (SELECT MAX(revision) FROM app_commits) AS lastCommit`).first();
  const marker = await execute(read(markerPath));
  if (revision !== 1 || marker.revision !== revision || marker.documents.length !== 1
    || counts.documents !== 1 || counts.commits !== 1 || counts.lastCommit !== 1) {
    throw new Error('AGENDIA_QUOTA_REQUIRES_NEW_DATABASE');
  }
  const oldWriterStoppedAt = Date.now();
  const proof = JSON.stringify({
    version: 1, localOnly: true, database: 'agendia-data', sourceSha, checkedAt: oldWriterStoppedAt,
    previousWriter: 'none', revision, counts, bookingAdmissionProtocol: marker.documents[0].data,
  }) + '\n';
  const reviewArtifactSha256 = sha256(proof);
  const data = quotaProtocolSchema.parse({ version: 2, minimumWriterProtocol: 2, sourceSha, oldWriterStoppedAt, reviewArtifactSha256 });
  if (persistent) {
    mkdirSync(evidenceDirectory, { recursive: true });
    writeFileSync(evidencePath(reviewArtifactSha256), proof, { flag: 'wx', mode: 0o600 });
  }
  const result = await execute(commit(revision, [{ op: 'create', path: quotaPath, data }]));
  assert.deepEqual((await execute(read(quotaPath))).documents, [{ path: quotaPath, data }]);
  return { quotaInitialized: true, revision: result.revision, reviewArtifactSha256 };
}

async function migrateEphemeral(db) {
  const directory = join(cloudflare, 'migrations-agendia');
  for (const name of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    // D1 exec splits on newlines. Keep trigger bodies in the same SQL program.
    const sql = readFileSync(join(directory, name), 'utf8').replace(/^--.*$/gm, '').replace(/\r?\n/g, ' ');
    await db.exec(sql);
  }
}

async function smoke(db, files, execute) {
  const introducedBySha = 'a'.repeat(40);
  // Even a partial import with revision 0 must block automatic initialization.
  await db.prepare("INSERT INTO app_documents(path, parent, document_id, data, updated_at) VALUES ('businesses/partial', 'businesses', 'partial', '{}', 1)").run();
  await assert.rejects(bootstrap(db, execute, introducedBySha), /AGENDIA_NONEMPTY_WITHOUT_MARKER/);
  await db.prepare("DELETE FROM app_documents WHERE path = 'businesses/partial'").run();
  assert.deepEqual(await bootstrap(db, execute, introducedBySha), { initialized: true, revision: 1 });
  assert.deepEqual(await bootstrap(db, execute, 'b'.repeat(40)), { initialized: false, revision: 1 });
  assert.equal((await execute(read(markerPath))).documents[0].data.introducedBySha, introducedBySha);

  await assert.rejects(execute(commit(1, [{ op: 'delete', path: markerPath }])), { code: 'DATA_INVALID' });
  await assert.rejects(execute(commit(1, [{ op: 'set', path: markerPath, data: {
    version: 1, minimumReader: 2, introducedBySha: 'b'.repeat(40),
  } }])), { code: 'DATA_INVALID' });

  const businessId = 'demo_agendia';
  const business = `businesses/${businessId}`;
  const policyId = sha256(JSON.stringify([businessId]));
  const receiptDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const records = [
    { path: business, data: { id: businessId, ownerUid: 'demo_owner' } },
    { path: `${business}/appointments/demo_appt`, data: { id: 'demo_appt', type: 'appointment', client: { uid: 'demo_client' }, startAt: 100, endAt: 200 } },
    { path: `${business}/bookingTimePolicies/current`, data: {
      version: 1, businessId, revision: 1, updatedAt: 1,
      rules: { minAdvanceMinutes: 0, maxHorizonDays: 366, rescheduleCutoffMinutes: 0, cancelCutoffMinutes: 0 },
    } },
    { path: `serverSettings/booking_policy_${policyId}`, data: {
      version: 2, businessId, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
      origin: 'admin', reason: 'demo', declaration: null, status: 'active', updatedAt: 1, updatedBy: 'demo_admin',
    } },
    { path: `${business}/externalReminderSettings/current`, data: {
      version: 1, businessId, revision: 1, enabled: false, updatedAt: 1, ownerUid: 'demo_owner', noticeVersion: null,
    } },
    { path: 'paymentImages/demo_receipt', data: { receiptDataUrl } },
  ];
  const { bookingPolicySchema } = await import(new URL('../src/lib/booking-admission.ts', import.meta.url).href);
  const { externalReminderSettingsRecordSchema } = await import(new URL('../shared/external-appointment-reminders.ts', import.meta.url).href);
  bookingPolicySchema.parse(records.find(record => record.path.startsWith('serverSettings/booking_policy_')).data);
  externalReminderSettingsRecordSchema.parse(records.find(record => record.path.endsWith('/externalReminderSettings/current')).data);
  const write = commit(1, records.map(record => ({ op: 'create', ...record })));
  const { revision } = await execute(write);
  assert.equal(revision, 2);
  await assert.rejects(bootstrapQuota(db, execute, introducedBySha, false), /AGENDIA_QUOTA_REQUIRES_NEW_DATABASE/);
  assert.deepEqual(await execute(write), { revision });
  await assert.rejects(execute({ ...write, requestId: randomUUID() }), { code: 'DATA_CONFLICT', status: 409 });
  for (const record of records) {
    assert.deepEqual(await execute(read(record.path)), { revision, documents: [record] });
  }
  const reminders = await execute({ action: 'read', read: {
    kind: 'query', path: 'externalReminderJobs', filters: [{ field: 'state', op: '==', value: 'pending' }],
    order: [{ field: 'nextCheckAt', direction: 'asc' }], limit: 1,
  } });
  assert.deepEqual(reminders.documents, []);
  const indexes = await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name GLOB 'app_external_reminder_jobs_*'").first();
  assert.equal(indexes.n, 5);
  const stored = await db.prepare("SELECT data,blob FROM app_documents WHERE path='paymentImages/demo_receipt'").first();
  assert.equal(Object.hasOwn(JSON.parse(stored.data), 'receiptDataUrl'), false);
  const { objects } = await files.list();
  assert.equal(objects.length, 1);
  assert.equal(JSON.parse(stored.blob).key, objects[0].key);
  return { revision, objects: objects.length, staleWriteRejected: true, replayVerified: true };
}

async function withLocalStorage(init, run) {
  const wrangler = require('wrangler');
  const { rawConfig } = wrangler.experimental_readRawConfig({ config: configPath });
  assertAgendiaStorage(rawConfig);
  const { executeDataCommand } = await import(new URL('../cloudflare/src/data.ts', import.meta.url).href);
  if (init) {
    const cli = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');
    execFileSync(process.execPath, [cli, 'd1', 'migrations', 'apply', 'AGENDIA_DB', '--config', configPath, '--local'], {
      cwd: cloudflare, windowsHide: true, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
    });
  }
  // Only instantiate local storage. No Workers, Containers or service bindings are started.
  const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', compatibilityDate: rawConfig.compatibility_date,
    d1Databases: { AGENDIA_DB: rawConfig.d1_databases[0].database_id ?? 'AGENDIA_DB' },
    r2Buckets: { AGENDIA_FILES: rawConfig.r2_buckets[0].bucket_name },
    ...(init && { resourcePersistencePath: join(cloudflare, '.wrangler/state/v3') }),
  }));
  try {
    const db = await local.getD1Database('AGENDIA_DB');
    const files = await local.getR2Bucket('AGENDIA_FILES');
    const execute = command => executeDataCommand(command, { SARIN_DB: db, SARIN_FILES: files });
    if (!init) await migrateEphemeral(db);
    return await run(db, files, execute);
  } finally {
    await local.dispose();
  }
}

export function withEmptyAgendiaTestStorage(run) {
  return withLocalStorage(false, (db, files, execute) => {
    async function initialize() {
      const sourceSha = 'a'.repeat(40);
      await bootstrap(db, execute, sourceSha);
      const proof = await bootstrapQuota(db, execute, sourceSha, false);
      const replay = await bootstrapQuota(db, execute, 'b'.repeat(40), false);
      assert.deepEqual(replay, { ...proof, quotaInitialized: false });
    }
    async function serve(request) {
      const { serveDataCommand } = await import(new URL('../cloudflare/src/data.ts', import.meta.url).href);
      return serveDataCommand(request, { SARIN_DB: db, SARIN_FILES: files });
    }
    return run({ db, files, execute, initialize, serve });
  });
}

export function withAgendiaTestStorage(run) {
  return withEmptyAgendiaTestStorage(async ({ initialize, execute }) => {
    await initialize();
    return run(execute);
  });
}

async function main(args) {
  const init = args[0] === '--init';
  const quota = args[1] === '--quota';
  if (args.length && (!init || args.length > 2 || (args.length === 2 && !quota))) {
    throw new Error('Uso local: node scripts/agendia-data-local.mjs [--init [--quota]]');
  }
  const result = await withLocalStorage(init, async (db, files, execute) => {
    let status;
    if (init) {
      const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cloudflare, encoding: 'utf8', windowsHide: true }).trim();
      status = await bootstrap(db, execute, sourceSha);
      if (quota) status = { ...status, ...await bootstrapQuota(db, execute, sourceSha, true) };
    } else {
      status = await smoke(db, files, execute);
    }
    const integrity = await db.prepare('PRAGMA quick_check').first('quick_check');
    assert.equal(integrity, 'ok');
    return { localOnly: true, database: 'agendia-data', bucket: 'agendia-files', integrity, ...status };
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
