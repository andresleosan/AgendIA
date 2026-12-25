import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { INDEPENDENT_ORIGIN } from '../pages-gateway/worker.mjs';
import { PUBLIC_KEYS } from './agendia-deployment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = async file => JSON.parse(await readFile(join(root, file), 'utf8'));

export function publicFirebase(env) {
  const result = Object.fromEntries(PUBLIC_KEYS.map(key => [key, env[key]]));
  if (result.NEXT_PUBLIC_FIREBASE_PROJECT_ID !== 'agendia-als'
    || result.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN !== 'agendia-als.firebaseapp.com'
    || !/^1:334150154375:web:[a-f0-9]+$/.test(result.NEXT_PUBLIC_FIREBASE_APP_ID ?? '')
    || !/^AIza[A-Za-z0-9_-]{20,100}$/.test(result.NEXT_PUBLIC_FIREBASE_API_KEY ?? '')) {
    throw new Error('AGENDIA_INDEPENDENT_FIREBASE');
  }
  return result;
}

export async function verifyIndependent() {
  const [web, api, pages] = await Promise.all([
    config('cloudflare/wrangler.agendia-web.jsonc'),
    config('cloudflare/wrangler.agendia-api.jsonc'),
    config('wrangler.agendia.jsonc'),
  ]);
  assert.equal(INDEPENDENT_ORIGIN, 'https://agendia-als.pages.dev');
  assert.equal(web.name, 'agendia-web-als');
  assert.equal(api.name, 'agendia-api');
  assert.deepEqual(pages, {
    name: 'agendia-als', pages_build_output_dir: './public', compatibility_date: '2026-10-13',
    vars: { AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN, AGENDIA_PROFILE: 'independent' },
    services: [{ binding: 'AGENDIA_API', service: api.name }, { binding: 'AGENDIA_WEB', service: web.name }],
  });
  for (const worker of [web, api]) {
    assert.equal(worker.workers_dev, false);
    assert.equal(worker.preview_urls, false);
    for (const key of ['services', 'routes', 'route', 'triggers', 'env']) assert.equal(worker[key], undefined);
    assert.equal(worker.containers.length, 1);
    assert.equal(worker.containers[0].max_instances, 1);
    assert.equal(worker.containers[0].image, worker === web ? '../Dockerfile' : '../Dockerfile.api');
    assert.equal(worker.containers[0].image_build_context, '..');
  }
  assert.deepEqual(web.vars, { AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN });
  assert.deepEqual(web.containers[0].image_vars, Object.fromEntries(PUBLIC_KEYS.map(key => [key, ''])));
  for (const key of ['oidc_tokens', 'd1_databases', 'r2_buckets']) assert.equal(web[key], undefined);
  assert.deepEqual(api.vars, { AGENDIA_FIREBASE_PROJECT_ID: 'agendia-als', AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN });
  assert.deepEqual(api.d1_databases, [{ binding: 'AGENDIA_DB', database_name: 'agendia-data', database_id: 'cc9eba64-807c-446d-a56c-d05a6feafa1d', migrations_dir: 'migrations-agendia' }]);
  assert.deepEqual(api.r2_buckets, [{ binding: 'AGENDIA_FILES', bucket_name: 'agendia-files' }]);
  assert.deepEqual(api.oidc_tokens, [{ binding: 'AGENDIA_IDENTITY', audience: 'https://iam.googleapis.com/projects/334150154375/locations/global/workloadIdentityPools/agendia-workers/providers/agendia-api' }]);
  return { pages, api, web };
}

// Stage in a new directory so the legacy landing, QR codes and bindings can never leak into this upload.
export async function stagePages(parent, offline = false) {
  const { pages } = await verifyIndependent();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'agendia-als-'));
  const output = join(dir, 'public');
  await mkdir(output);
  await writeFile(join(dir, 'wrangler.jsonc'), JSON.stringify(pages));
  await writeFile(join(output, '_routes.json'), JSON.stringify({ version: 1, include: ['/*'], exclude: [] }));
  if (offline) {
    await writeFile(join(output, '_worker.js'), "export default {fetch(){return new Response('AgendIA en mantenimiento.',{status:503,headers:{'Cache-Control':'no-store','Retry-After':'300'}})}};");
  } else {
    await copyFile(join(root, 'pages-gateway/worker.mjs'), join(output, '_worker.js'));
  }
  return dir;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await verifyIndependent();
  console.log('Perfil independiente de AgendIA validado sin publicar.');
}
