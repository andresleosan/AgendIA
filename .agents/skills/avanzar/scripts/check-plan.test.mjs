import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlan, loadPlan, selectNext, validatePlan, verifySource } from './check-plan.mjs';
import { savePlan, transition } from './update-task.mjs';

const sha = 'd'.repeat(40);
const origin = 'https://github.com/andresleosan/AgendIA.git';
const validSource = { branch: 'main', localSha: sha, remoteSha: sha, aligned: true };
function git(args) {
  switch (args[0]) {
    case 'remote': return origin;
    case 'rev-parse': return sha;
    case 'branch': return 'main';
    case 'ls-remote': return sha + '\trefs/heads/main';
    case 'status': return ' M README.md\n?? local.note\n';
    default: throw new Error('Unexpected Git operation ' + args[0]);
  }
}
function pendingPlan() {
  const task = (id, dependsOn = []) => ({ id, title: id, acceptance: 'Synthetic fixture', status: 'pending', dependsOn });
  return {
    schemaVersion: 1, repository: 'andresleosan/AgendIA', revision: 1, currentTaskId: null,
    tasks: [task('AG-DB'), task('AG-AUTH', ['AG-DB']), task('AG-QA', ['AG-AUTH']),
      { ...task('AG-WA', ['AG-QA']), status: 'deferred', resume: 'Waiting for a dedicated number.' }],
  };
}

test('the versioned plan is valid and all non-deferred work is reachable', () => {
  const plan = loadPlan();
  for (let task = selectNext(plan); task; task = selectNext(plan)) {
    task.status = 'done';
    task.evidence = { sha, result: 'Synthetic test fixture.' };
    plan.currentTaskId = null;
  }
  assert.ok(plan.tasks.every(task => ['deferred', 'done'].includes(task.status)));
});

test('the empty launch needs QA and isolated resources, never an import or WhatsApp', () => {
  const plan = loadPlan();
  const deps = id => plan.tasks.find(task => task.id === id).dependsOn;
  assert.deepEqual(deps('AG-CLOUD'), []);
  assert.ok(deps('AG-LIVE').includes('AG-QA'));
  assert.ok(deps('AG-LIVE').includes('AG-CLOUD'));
  const seen = new Set();
  function visit(id) {
    if (seen.has(id)) return;
    seen.add(id);
    deps(id).forEach(visit);
  }
  visit('AG-LIVE');
  assert.ok(!seen.has('AG-MIGRATE') && !seen.has('AG-WA'));
  assert.ok(!deps('AG-QA').includes('AG-CLOUD'));
});

test('explicit cloud work keeps the local queue and cannot skip QA, active work or Git checks', () => {
  const plan = pendingPlan();
  const task = (id, dependsOn) => ({ id, title: id, status: 'pending', acceptance: id, dependsOn });
  plan.tasks.push(task('AG-TERMS', []), task('AG-CLOUD', []), task('AG-LIVE', ['AG-QA', 'AG-CLOUD']));
  assert.equal(selectNext(plan).id, 'AG-DB');
  assert.deepEqual(checkPlan(['--next'], plan, git).availableOperations, ['AG-CLOUD']);
  const start = (p, id) => transition(p, 'start', id, '', validSource);
  assert.throws(() => start(plan, 'AG-TERMS'));
  assert.throws(() => start(plan, 'AG-LIVE'));
  assert.throws(() => transition(plan, 'start', 'AG-CLOUD', '', { aligned: false }));
  const busy = start(plan, 'AG-DB');
  assert.deepEqual(checkPlan(['--next'], busy, git).availableOperations, []);
  assert.throws(() => start(busy, 'AG-CLOUD'));
  let state = start(plan, 'AG-CLOUD');
  for (const id of ['AG-CLOUD', 'AG-DB', 'AG-AUTH', 'AG-QA']) {
    if (id !== 'AG-CLOUD') state = start(state, id);
    state = transition(state, 'finish', id, 'Synthetic evidence', validSource);
    if (id !== 'AG-QA') assert.throws(() => start(state, 'AG-LIVE'));
  }
  assert.equal(selectNext(state).id, 'AG-TERMS');
  assert.deepEqual(checkPlan(['--next'], state, git).availableOperations, ['AG-LIVE']);
  assert.equal(start(state, 'AG-LIVE').currentTaskId, 'AG-LIVE');
});

test('deferred WhatsApp does not block other work, including QA', () => {
  const plan = pendingPlan();
  plan.tasks.unshift(plan.tasks.pop());
  assert.equal(selectNext(plan).id, 'AG-DB');
  for (const task of plan.tasks.filter(t => t.status === 'pending')) {
    assert.equal(selectNext(plan)?.id, task.id);
    if (task.id === 'AG-QA') assert.equal(checkPlan(['--ready-for-qa'], plan, git).sourceVerified, true);
    task.status = 'done';
    task.evidence = { sha, result: 'Synthetic test fixture.' };
  }
  assert.equal(selectNext(plan), null);
});

test('the CLI checks only AgendIA and never writes to Git', () => {
  const calls = [];
  const result = checkPlan(['--next'], pendingPlan(), args => { calls.push(args); return git(args); });
  assert.equal(result.next, 'AG-DB');
  assert.equal(result.source.repository, 'andresleosan/AgendIA');
  assert.equal(result.source.changedEntries, 2);
  assert.equal(result.source.dirty, true);
  assert.equal(result.source.aligned, true);
  assert.ok(calls.some(args => args.includes('--push')));
  assert.ok(calls.some(args => args[0] === 'ls-remote' && args.includes('origin') && args.includes('refs/heads/main')));
  assert.throws(() => checkPlan(['--other'], pendingPlan(), git), /Uso/);
  assert.throws(() => checkPlan(['--ready-for-qa'], pendingPlan(), git), /AG-QA/);
  checkPlan([], pendingPlan(), () => assert.fail('Reading the plan must work offline'));
});

test('rejects foreign, ambiguous or missing sources', () => {
  for (const replacement of ['https://github.com/other/AgendIA.git', origin + '\n' + origin, 'https://github.com/andresleosan/AgendIA-other.git']) {
    for (const push of [false, true]) {
      assert.throws(() => verifySource(args => args[0] === 'remote' && args.includes('--push') === push ? replacement : git(args)), /origin/);
    }
  }
  for (const [operation, value] of [['branch', ''], ['branch', 'preview'], ['ls-remote', ''], ['ls-remote', sha + '\trefs/heads/other'], ['rev-parse', 'n/a']]) {
    assert.throws(() => verifySource(args => args[0] === operation ? value : git(args)));
  }
  assert.throws(() => checkPlan(['--next'], pendingPlan(), () => { throw Error('unreachable'); }));
});

test('a local commit pending delivery preserves the task and blocks new selection', () => {
  const plan = transition(pendingPlan(), 'start', 'AG-DB', '', validSource);
  const out = checkPlan(['--next'], plan, args => args[0] === 'rev-parse' ? 'a'.repeat(40) : git(args));
  assert.equal(out.sourceVerified, false);
  assert.equal(out.next, null);
  assert.equal(out.currentTaskId, 'AG-DB');
  assert.equal(out.source.aligned, false);
});

test('rejects invalid references, cycles, duplicate tasks, states, absent evidence and false closure', () => {
  for (const corrupt of [
    p => { p.repository = 'foreign'; },
    p => { p.revision = 0; },
    p => { p.tasks[1].dependsOn = ['AG-NOPE']; },
    p => { p.tasks[0].dependsOn = [p.tasks[1].id]; p.tasks[1].dependsOn = [p.tasks[0].id]; },
    p => { p.tasks.push(p.tasks[0]); },
    p => { p.tasks[0].status = 'published'; },
    p => { p.tasks[0].status = 'done'; },
    p => { p.tasks[1].status = 'done'; p.tasks[1].evidence = { sha, result: 'Synthetic' }; },
    p => { p.tasks[0].status = 'in_progress'; },
    p => { p.currentTaskId = p.tasks[0].id; },
    p => { p.tasks[0].status = 'needs_input'; p.currentTaskId = p.tasks[0].id; },
    p => { p.tasks[0].acceptance = ''; },
  ]) {
    const plan = pendingPlan();
    corrupt(plan);
    assert.throws(() => validatePlan(plan));
  }
});

test('one task at a time with persisted resumption and evidence', () => {
  let plan = pendingPlan();
  const initial = plan.revision;
  const update = (action, id, note = '') => transition(plan, action, id, note, validSource);
  assert.throws(() => update('start', 'AG-WA'));
  assert.throws(() => update('finish', 'AG-DB', 'premature'));
  plan = update('start', 'AG-DB');
  assert.throws(() => update('start', 'AG-AUTH'));
  assert.throws(() => update('pause', 'AG-DB'));
  plan = update('pause', 'AG-DB', 'Se necesita un contrato.');
  assert.equal(selectNext(plan).resume, 'Se necesita un contrato.');
  assert.throws(() => update('finish', 'AG-DB', 'sin reanudar'));
  plan = update('resume', 'AG-DB');
  assert.throws(() => update('finish', 'AG-DB'));
  plan = update('finish', 'AG-DB', 'node --test, 12 pruebas aprobadas en local.');
  assert.equal(plan.revision, initial + 4);
  assert.equal(plan.currentTaskId, null);
  assert.equal(plan.tasks[0].evidence.sha, sha);
  assert.equal(selectNext(plan).id, 'AG-AUTH');
});

test('atomic save refuses stale revisions and competing writers', t => {
  const root = mkdtempSync(join(tmpdir(), 'agendia-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'tasks.json');
  const original = pendingPlan();
  writeFileSync(file, JSON.stringify(original));
  const updated = transition(original, 'start', 'AG-DB', '', validSource);
  savePlan(file, original.revision, updated);
  const saved = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(saved), updated);
  assert.throws(() => savePlan(file, original.revision, updated));
  writeFileSync(file + '.lock', 'busy');
  assert.throws(() => savePlan(file, updated.revision, transition(updated, 'pause', 'AG-DB', 'Falta verificar', validSource)));
  assert.equal(readFileSync(file, 'utf8'), saved);
  assert.equal(readFileSync(file + '.lock', 'utf8'), 'busy');
});
