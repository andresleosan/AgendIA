---
name: avanzar
description: Reanuda una tarea del plan propio de AgendIA cuando el usuario pida /avanzar en este repositorio.
---

# Avanzar en AgendIA

Trabaja en la raíz del repositorio `andresleosan/AgendIA`. Este proyecto tiene su propio plan. Lee AGENTS.md, [la guía del plan](../../../docs/implementation/agendia/PLAN.md) y, antes de modificar pantallas, DESIGN.md. Conserva a Sarin Bot como mascota y asistente. El nombre del asistente no determina el repositorio de trabajo.

## Seleccionar una tarea

1. Ejecuta `node .agents/skills/avanzar/scripts/check-plan.mjs --next`. La única fuente de progreso es [tasks.json](../../../docs/implementation/agendia/tasks.json) en este mismo checkout. No abras otro proyecto para resolver la selección ni uses un alias global destinado a otra aplicación.
2. Si Git falla o `sourceVerified` es falso, conserva los archivos locales y resuelve la divergencia antes de iniciar otra tarea. Evita resets y pushes automáticos. Con `dirty: true`, revisa los cambios existentes y evita incorporarlos accidentalmente.
3. Lee el contrato de `task`. Para `in_progress`, continúa el mismo ID. Para `needs_input`, comprueba primero si se resolvió la cuestión descrita en `resume`. Si sigue bloqueada, comunica el paso pendiente y conserva el ID. Si `next` es nulo, distingue el trabajo diferido de un cierre total. La nueva línea de WhatsApp puede esperar.
4. Ejecuta una tarea por invocación. Usa `update-task.mjs` con la revisión vigente para iniciar, pausar, reanudar o finalizar según la guía. Antes de actuar comprueba el alcance y las autorizaciones. El plan describe objetivos futuros, no concede permisos para publicar o mover datos.
5. Sigue `next` por defecto. Solo una solicitud explícita aplicable permite adelantar una operación de `availableOperations`. El inicio de AgendIA es con D1, R2 y Firebase propios y vacíos. No importes datos heredados. La cuota de Firebase no impide continuar el trabajo local. Para el alcance de citas consulta la [conciliación](../../../docs/implementation/agendia/conciliacion.md).

## Verificar y cerrar

- Comprueba el criterio de aceptación y los fallos esperados con datos de demostración. Ejecuta las pruebas pertinentes de AGENTS.md. Si modificas el selector o el plan, ejecuta también `node --test .agents/skills/avanzar/scripts/*.test.mjs`.
- Registra resultados comprobados y límites en el mismo estado. Separa una prueba local de las verificaciones remotas. No marques una tarea como terminada solo por haber escrito su diseño.
- Si falta una decisión material, registra con `pause` qué falta y qué comprobaste. No guardes secretos, datos de clientes ni exportaciones.
- No hagas push, despliegues, cambios remotos, migraciones reales ni envíos por el mero hecho de invocar esta skill. Aplica las autorizaciones expresas vigentes para cada efecto y confirma el resultado antes de repetirlo.
- Vuelve a leer el selector y responde en español con el ID, cambios, pruebas, límites y el paso concreto para continuar en AgendIA. No inicies otra tarea al cerrar.
