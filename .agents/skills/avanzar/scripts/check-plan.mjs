import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const control = 'E:/Proyectos/Sarin Bot';

export function checkPlan(args, run = spawnSync) {
  if (args.some(arg => !['--next', '--ready-for-qa', '--check-both'].includes(arg))) {
    throw new Error('Uso: check-plan.mjs [--next] [--ready-for-qa] [--check-both]');
  }
  const flags = new Set([...args, '--check-both']);
  const result = run(process.execPath, ['.agents/skills/avanzar/scripts/check-plan.mjs', ...flags],
    { cwd: control, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'win32' || !existsSync(control + '/docs/implementation/fresha/tasks.json')) {
      throw new Error('Falta el control de Sarin Bot en ' + control + '. No crear un estado en AgendIA.');
    }
    process.exitCode = checkPlan(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
