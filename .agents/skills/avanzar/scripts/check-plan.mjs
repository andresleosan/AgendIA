import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../../../', import.meta.url));
export const planPath = resolve(root, 'docs/implementation/agendia/tasks.json');
export const repository = 'andresleosan/AgendIA';
const origins = new Set(['https://github.com/', 'git@github.com:', 'ssh://git@github.com/']
  .flatMap(prefix => [prefix + repository, prefix + repository + '.git']));
const statuses = ['pending', 'in_progress', 'needs_input', 'done', 'deferred'];
const active = task => ['in_progress', 'needs_input'].includes(task.status);
const complete = task => task.status === 'done';
const text = value => typeof value === 'string' && value.trim().length > 0;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };

export function validatePlan(plan) {
  requireValue(plan?.schemaVersion === 1 && plan.repository === repository &&
    Number.isSafeInteger(plan.revision) && plan.revision > 0 &&
    Array.isArray(plan.tasks) && plan.tasks.length > 0, 'Plan de AgendIA inválido');
  const byId = new Map();
  for (const task of plan.tasks) {
    requireValue(text(task?.id) && /^AG-[A-Z0-9-]+$/.test(task.id) && !byId.has(task.id),
      'Identificador inválido o repetido');
    requireValue(text(task.title) && text(task.acceptance) && statuses.includes(task.status) &&
      Array.isArray(task.dependsOn) && new Set(task.dependsOn).size === task.dependsOn.length,
      'Contrato inválido en ' + task.id);
    if (complete(task)) {
      requireValue(sha(task.evidence?.sha) && text(task.evidence.result), 'Falta evidencia en ' + task.id);
    }
    if (task.status === 'needs_input' || task.status === 'deferred') {
      requireValue(text(task.resume), 'Falta continuación en ' + task.id);
    }
    byId.set(task.id, task);
  }
  const visiting = new Set(), visited = new Set();
  function visit(task) {
    if (visited.has(task.id)) return;
    requireValue(!visiting.has(task.id), 'Ciclo en ' + task.id);
    visiting.add(task.id);
    for (const id of task.dependsOn) {
      const dependency = byId.get(id);
      requireValue(dependency, 'Dependencia desconocida en ' + task.id);
      requireValue(!(active(task) || complete(task)) || complete(dependency), 'Dependencia pendiente en ' + task.id);
      visit(dependency);
    }
    visiting.delete(task.id);
    visited.add(task.id);
  }
  plan.tasks.forEach(visit);
  const current = plan.tasks.filter(active);
  requireValue(current.length <= 1 && plan.currentTaskId === (current[0]?.id ?? null), 'Tarea activa incoherente');
  return plan;
}

export const loadPlan = (path = planPath) => validatePlan(JSON.parse(readFileSync(path, 'utf8')));

function eligible(plan) {
  const done = new Set(plan.tasks.filter(complete).map(task => task.id));
  return plan.tasks.filter(task => task.status === 'pending' && task.dependsOn.every(id => done.has(id)));
}

function availableOperations(plan) {
  if (plan.currentTaskId) return [];
  return eligible(plan).filter(task => ['AG-CLOUD', 'AG-LIVE'].includes(task.id)).map(task => task.id);
}

export function selectNext(plan, requestedId) {
  validatePlan(plan);
  if (plan.currentTaskId) return plan.tasks.find(task => task.id === plan.currentTaskId);
  if (requestedId && availableOperations(plan).includes(requestedId)) {
    return plan.tasks.find(task => task.id === requestedId);
  }
  return eligible(plan)[0] ?? null;
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }).trim();
  } catch {
    throw new Error('No se pudo verificar Git para AgendIA (' + args[0] + ').');
  }
}

export function verifySource(git = runGit) {
  for (const direction of [[], ['--push']]) {
    const url = git(['remote', 'get-url', ...direction, '--all', 'origin']);
    requireValue(origins.has(url), 'origin debe apuntar exclusivamente a ' + repository);
  }
  const branch = git(['branch', '--show-current']);
  requireValue(branch === 'main', 'AgendIA debe estar en main');
  const localSha = git(['rev-parse', 'HEAD']);
  const remote = git(['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/main']);
  const remoteSha = /^([a-f0-9]{40})\trefs\/heads\/main$/.exec(remote)?.[1];
  requireValue(sha(localSha) && sha(remoteSha), 'No se pudo verificar el SHA de main');
  const changedEntries = git(['status', '--porcelain=v1', '--untracked-files=normal']).split(/\r?\n/).filter(Boolean).length;
  return { repository, branch, localSha, remoteSha, aligned: localSha === remoteSha, dirty: changedEntries > 0, changedEntries };
}

export function checkPlan(args, plan = loadPlan(), git = runGit) {
  requireValue(args.every(flag => ['--next', '--ready-for-qa'].includes(flag)),
    'Uso: check-plan.mjs [--next] [--ready-for-qa]');
  const task = selectNext(plan);
  const counts = Object.fromEntries(statuses.map(status => [status, plan.tasks.filter(t => t.status === status).length]));
  const summary = { valid: true, repository, revision: plan.revision, tasks: plan.tasks.length, counts, currentTaskId: plan.currentTaskId };
  if (!args.length) return summary;
  if (args.includes('--ready-for-qa')) {
    const qa = plan.tasks.find(t => t.id === 'AG-QA');
    const done = new Set(plan.tasks.filter(complete).map(t => t.id));
    requireValue(qa && qa.dependsOn.every(id => done.has(id)), 'Faltan prerrequisitos de AG-QA');
  }
  const source = verifySource(git);
  if (!source.aligned) {
    return { ...summary, source, sourceVerified: false, next: null, error: 'Conciliar HEAD y origin/main conservando los cambios locales.' };
  }
  return { ...summary, source, sourceVerified: true, next: task?.id ?? null, task,
    availableOperations: availableOperations(plan) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkPlan(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.sourceVerified === false) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ next: null, error: error.message }));
    process.exitCode = 1;
  }
}
