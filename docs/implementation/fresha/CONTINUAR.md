# Continuar en AgendIA

El plan propio de AgendIA está en [docs/implementation/agendia/PLAN.md](../agendia/PLAN.md). Ejecuta `/avanzar` con la [skill local](../../../.agents/skills/avanzar/SKILL.md) o consulta la tarea desde la raíz del repositorio.

```sh
node .agents/skills/avanzar/scripts/check-plan.mjs --next
```

El [registro de AgendIA](../agendia/tasks.json) es la única autoridad de progreso de este proyecto. Las referencias históricas de Fresha se concilian por contrato y propiedad de cada tarea.
