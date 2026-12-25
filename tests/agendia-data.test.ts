import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertAgendiaStorage } from '../scripts/agendia-data-local.mjs';

const script = fileURLToPath(new URL('../scripts/agendia-data-local.mjs', import.meta.url));
const database = { binding: 'AGENDIA_DB', database_name: 'agendia-data', migrations_dir: 'migrations-agendia' };
const bucket = { binding: 'AGENDIA_FILES', bucket_name: 'agendia-files' };
const config = { name: 'agendia-api', d1_databases: [database], r2_buckets: [bucket] };

describe('AgendIA storage isolation', () => {
  it('rejects other projects, remote development bindings and the inherited migration chain', () => {
    expect(() => assertAgendiaStorage(config)).not.toThrow();
    for (const invalid of [
      { name: 'sarin-bot-app' },
      { d1_databases: [{ ...database, database_name: 'sarin-bot-data' }] },
      { d1_databases: [{ ...database, migrations_dir: 'migrations' }] },
      { d1_databases: [{ ...database, remote: true }] },
      { d1_databases: [{ ...database, preview_database_id: 'another-database' }] },
      { d1_databases: [database, { binding: 'SARIN_DB' }] },
      { r2_buckets: [{ ...bucket, bucket_name: 'sarin-bot-files' }] },
      { r2_buckets: [{ ...bucket, remote: true }] },
      { r2_buckets: [{ ...bucket, preview_bucket_name: 'other-bucket' }] },
      { r2_buckets: [] },
    ]) expect(() => assertAgendiaStorage({ ...config, ...invalid })).toThrow('AGENDIA_STORAGE_SCOPE');
  });

  it('never forwards a remote switch to Wrangler', () => {
    expect(() => execFileSync(process.execPath, [script, '--init', '--remote'], {
      windowsHide: true, stdio: 'pipe',
    })).toThrow('Uso local');
  });

  it('applies the independent schema and exercises the actual data protocol in local D1 and R2', () => {
    const output = execFileSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
    expect(JSON.parse(output)).toMatchObject({
      localOnly: true, database: 'agendia-data', bucket: 'agendia-files', integrity: 'ok',
      revision: 2, objects: 1, staleWriteRejected: true, replayVerified: true,
    });
  }, 45_000);
});
