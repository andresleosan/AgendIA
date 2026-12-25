---
name: avanzar
description: Reanudar /avanzar desde AgendIA usando el plan único de Sarin Bot y las fuentes verificadas de ambos proyectos.
---

# Avanzar desde AgendIA

Lee AGENTS.md y, antes de cambiar interfaces, DESIGN.md en AgendIA. La dirección del plan corresponde a `E:/Proyectos/Sarin Bot`. Lee allí AGENTS.md, .agents/skills/avanzar/SKILL.md y docs/implementation/fresha/PLAN.md. Sigue la skill canónica para una sola tarea y conserva su ID durante una entrega parcial.

Desde AgendIA ejecuta `node .agents/skills/avanzar/scripts/check-plan.mjs --next`. La entrada llama al selector canónico y comprueba también AgendIA. Si falla, resuelve la discrepancia de fuentes antes de implementar. Nunca inicialices aquí un tasks.json ni uses las referencias heredadas como estado.

Implementa las pantallas de citas, el gateway y su host en AgendIA. Implementa la API compartida, Hub y datos en Sarin Bot. Para trabajo mixto valida primero el contrato en Sarin Bot y luego la interfaz con su gateway. Registra evidencia por repositorio, SHA y ejecución en el control de Sarin Bot. Respeta AGENTS.md de cada destino, incluida la autorización explícita de la sesión para desplegar AgendIA. No actives proveedores ni realices envíos reales.
