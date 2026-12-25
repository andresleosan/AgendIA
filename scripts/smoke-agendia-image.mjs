import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const [profile, image] = process.argv.slice(2);
assert.ok(['ui', 'api'].includes(profile) && /^agendia-(ui|api):[a-z0-9-]+$/.test(image) && image.startsWith('agendia-' + profile + ':'));
const checks = profile === 'api' ? [
  ['/api/businesses/demo/catalog', 401], ['/api/businesses/demo/manual-appointments', 401],
  ['/api/businesses/demo/booking-time-rules', 401], ['/api/businesses/demo/inbox', 401],
  ['/dashboard/catalog', 404], ['/api/session', 401], ['/api/admin', 401], ['/api/admin/payment-accounts', 401], ['/api/admin/booking-data-policy', 401],
  ['/api/admin/platform-support/conversations', 401], ['/api/admin/platform-support/notifications', 404],
  ['/api/platform-whatsapp/link', 404], ['/api/internal/recovery', 404], ['/dashboard', 404], ['/admin/agendia', 404],
] : [
  ['/dashboard/catalog', 200], ['/dashboard/booking-rules', 200], ['/dashboard/manual-appointment', 200],
  ['/api/businesses/demo/catalog', 404], ['/api/businesses/demo/inbox', 404],
  ['/dashboard', 200], ['/admin/agendia', 200], ['/ayuda', 200], ['/soporte', 200],
  ['/admin', 404], ['/api/session', 404], ['/api/admin', 404], ['/api/sarin/health', 404],
];
// The server and the probe live only for this isolated container. No ports or volumes.
execFileSync('docker', ['run', '--rm', '--network', 'none', image, 'node', '--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import { setTimeout as delay } from 'node:timers/promises';
  try {
    await import('./server.js');
    for (const [path, status] of ${JSON.stringify(checks)}) {
      let response;
      for (let attempt = 0; attempt < 60 && !response; attempt++) {
        try { response = await fetch('http://127.0.0.1:3000' + path, { redirect: 'manual' }); }
        catch { await delay(300); }
      }
      assert.equal(response?.status, status, path);
      console.log(status, path);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  process.exit(0);
`], { stdio: 'inherit', timeout: 90000 });
