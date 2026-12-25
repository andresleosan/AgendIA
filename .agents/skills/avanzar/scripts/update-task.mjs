import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlan, planPath, selectNext, validatePlan, verifySource } from './check-plan.mjs';

export function transition(plan, action, id, note, source) {
  const updated = structuredClone(plan);
  const task = selectNext(updated, action === 'start' ? id : undefined);
  if (!task || task.id !== id) throw new Error('Selecciona la tarea indicada por --next');
  if (action !== 'pause' && !source?.aligned) throw new Error('Conciliar primero la fuente de AgendIA');
  const result = note?.trim();
  if (action === 'start' && task.status === 'pending') {
    task.status = 'in_progress';
    updated.currentTaskId = id;
  } else if (action === 'pause' && task.status === 'in_progress' && result) {
    task.status = 'needs_input';
    task.resume = result;
  } else if (action === 'resume' && task.status === 'needs_input') {
    task.status = 'in_progress';
  } else if (action === 'finish' && task.status === 'in_progress' && result) {
    task.status = 'done';
    task.evidence = { sha: source.localSha, dirty: source.dirty, result };
    delete task.resume;
    updated.currentTaskId = null;
  } else {
    throw new Error('Transición inválida. pause y finish requieren una nota.');
  }
  updated.revision++;
  return validatePlan(updated);
}

export function savePlan(file, revision, updated) {
  validatePlan(updated);
  const lock = file + '.lock';
  const fd = openSync(lock, 'wx');
  try {
    if (loadPlan(file).revision !== revision || updated.revision !== revision + 1) {
      throw new Error('La revisión cambió. Releer el plan antes de actualizar.');
    }
    writeFileSync(fd, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  } catch (error) {
    closeSync(fd);
    rmSync(lock);
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(lock, file);
  } catch (error) {
    rmSync(lock);
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, id, revision, note, ...extra] = process.argv.slice(2);
    const plan = loadPlan();
    if (extra.length || !['start', 'pause', 'resume', 'finish'].includes(action) || String(plan.revision) !== revision) {
      throw new Error('Uso: update-task.mjs start|pause|resume|finish ID REVISION_VIGENTE [nota]');
    }
    const updated = transition(plan, action, id, note, action === 'pause' ? null : verifySource());
    savePlan(planPath, plan.revision, updated);
    console.log(JSON.stringify({ revision: updated.revision, currentTaskId: updated.currentTaskId, task: id, action }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
