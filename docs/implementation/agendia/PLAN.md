# Plan de AgendIA

AgendIA gestiona sus propias tareas de citas, datos, administración y soporte. Sarin Bot sigue siendo la mascota y el asistente. El código, el selector y el [registro de progreso](tasks.json) viven en este repositorio. Se puede clonar AgendIA y trabajar con su plan sin instalar otro proyecto.

Consulta la [validación local de la separación](validacion-local.md) para revisar los resultados, las pruebas omitidas y las operaciones remotas pendientes. Las [ampliaciones de citas](ampliaciones-de-citas.md) detallan qué comportamientos se verificaron y qué falta para habilitar las modalidades futuras.

## Uso de /avanzar

En una sesión de AgendIA escribe `/avanzar`. Si el editor resuelve una skill global de otro proyecto, indica «Lee .agents/skills/avanzar/SKILL.md de AgendIA y ejecuta la tarea seleccionada». La [skill local](../../../.agents/skills/avanzar/SKILL.md) ejecuta una tarea por invocación.

Desde la raíz y con Node 24.22.1, usa los siguientes comandos de consulta. No requieren dependencias de la aplicación.

| Comando | Resultado |
| --- | --- |
| `node .agents/skills/avanzar/scripts/check-plan.mjs` | Valida el registro sin conexión y muestra revisión y recuentos. |
| `node .agents/skills/avanzar/scripts/check-plan.mjs --next` | Comprueba la fuente en vivo y devuelve el ID, estado y criterio de aceptación de la tarea seleccionada. |
| `node .agents/skills/avanzar/scripts/check-plan.mjs --ready-for-qa` | Comprueba los prerrequisitos de AG-QA y la fuente. No ejecuta la campaña de pruebas. |
| `node --test .agents/skills/avanzar/scripts/*.test.mjs` | Comprueba las reglas de selección, continuidad, origen y escritura. |

El selector verifica que los únicos remotos de lectura y escritura de `origin` apuntan a `andresleosan/AgendIA`, que la rama actual es `main` y que HEAD coincide con el SHA consultado en GitHub mediante `git ls-remote`. Informa los cambios sin commit por separado. Si hay una discrepancia, se conserva el progreso y se bloquea la selección hasta conciliar las fuentes. Un fallo de red no autoriza a sobreescribir cambios locales.

## Registrar avances

Lee `revision` en la salida del selector. Cada escritura incrementa ese número y exige el valor previo. Sustituye `ID` por el seleccionado y `REVISION` por el último valor observado. Elige la operación que corresponda.

```sh
node .agents/skills/avanzar/scripts/update-task.mjs start ID REVISION
node .agents/skills/avanzar/scripts/update-task.mjs pause ID REVISION "Comprobaciones y decisión pendiente"
node .agents/skills/avanzar/scripts/update-task.mjs resume ID REVISION
node .agents/skills/avanzar/scripts/update-task.mjs finish ID REVISION "Pruebas ejecutadas, resultados y límites"
```

El selector reanuda primero la tarea activa. Cuando queda libre, devuelve la primera pendiente con todas sus dependencias terminadas. Los estados `in_progress` y `needs_input` conservan ese lugar. Para detenerse con un bloqueo se puede registrar `pause` incluso sin red. Usa `resume` tras resolverlo. El cierre exige evidencia y registra el SHA y si hay cambios locales. Con cambios pendientes, el SHA identifica la base de trabajo. Solo una verificación explícita del commit, CI y despliegue acredita una publicación.

El archivo se guarda bajo bloqueo exclusivo con sustitución atómica. Si otra sesión ha escrito, relee la revisión y concilia sus cambios antes de repetir la operación. Si aparece `tasks.json.lock`, comprueba primero si sigue trabajando el escritor y conserva la posible actualización interrumpida antes de recuperar el registro. No incluyas archivos de bloqueo en Git. Versiona el estado junto con el trabajo autorizado.

## Prioridades y aceptación

**AgendIA empieza con D1, R2 y Firebase propios y vacíos.** No se importan cuentas, citas, negocios, archivos, cuotas, conversaciones ni consentimientos. El alcance actual conserva la producción existente sin cambios. Sarin Bot permanece como mascota y asistente de reservas.

| Orden local | Entrega | Cómo comprobarla |
| --- | --- | --- |
| 1. Separación | AG-DB, AG-AUTH, AG-API, AG-ADMIN, AG-ROUTES | Probar esquema, identidad, servidor `agendia-api`, administración y navegación desde `agendia-web` con datos sintéticos. |
| 2. Continuidad | AG-CONSENT, AG-BOT, AG-SUPPORT, AG-PLAN, AG-RESTORE | Probar consentimientos nuevos, asistencia opcional, soporte, recordatorios y restauración de datos propios de prueba. Comprobar la [conciliación de citas](conciliacion.md). |
| 3. Aceptación local | AG-QA | Verificar los recorridos actuales con cliente, propietario y administrador. Registrar qué pudo probarse y qué queda fuera. |
| 4. Citas | AG-TERMS, AG-DEADLINES, AG-CANCEL, AG-CANCEL-UI, AG-ATTENDANCE | Conservar los plazos aceptados, recuperar una cancelación incierta y corregir resultados con historial. |
| 5. Atención y alta | AG-INBOX-DATA, AG-INBOX, AG-MANUAL, AG-MANUAL-UI | Aislar la bandeja del negocio y permitir altas del propietario sin crear un cliente ficticio. |
| 6. Ampliaciones | AG-AGENDA, AG-CATALOG, AG-CAPACITY, AG-WAIT, AG-TEAM, AG-CLIENTS | Concretar vistas, servicios, capacidad, espera, turnos y fichas. Desglosar los diseños antes de contarlos como funciones disponibles. |

La aceptación de la separación cubre el producto actual. Las ampliaciones comerciales se validan al incorporarlas. Una función nueva que se incluya en una entrega necesita sus propias pruebas y la regresión del candidato.

## Recursos y operaciones con permiso

- **AG-CLOUD** puede adelantarse si hay autorización para el entorno. Ya se crearon D1 `agendia-data` y R2 `agendia-files`. La cuota de proyectos impide completar Firebase. Mientras se resuelve, dejar la tarea pendiente y continuar en local. Para completarla, verificar proyecto, permisos y destinos propios sin conectar tráfico real.
- **AG-LIVE** requiere AG-QA, AG-CLOUD y permiso de publicación para el cambio de producción. No se heredan permisos de entrega de otro proyecto ni de una versión anterior.
- **AG-MIGRATE** queda diferida. Solo una nueva decisión sobre importación justificaría evaluarla. **AG-WA** también queda diferida hasta disponer de una línea propia y autorización. Ninguna impide el lanzamiento. Los enlaces de contacto de cada negocio se conservan.

Cuando no hay tarea activa, `--next` muestra en `availableOperations` las operaciones cuyos requisitos técnicos están listos. Esta lista no concede permisos ni comprueba la cuota. Con una solicitud expresa aplicable se puede ejecutar `update-task.mjs start AG-CLOUD REVISION` o `update-task.mjs start AG-LIVE REVISION` si el ID figura en la lista. Esto no adelanta otras tareas ni permite saltar una tarea en curso. La selección normal mantiene la prioridad del trabajo local.

Para reactivar una tarea diferida tras la decisión correspondiente, cambiar su estado a `pending`, retirar su nota de aplazamiento y aumentar la revisión en una edición exclusiva. Validar antes de iniciar.

## Incorporar trabajo de citas

La [conciliación de AG-PLAN](conciliacion.md) asigna el trabajo de citas a AgendIA. Los identificadores de Fresha sirven para ubicar decisiones previas. Conserva los contratos útiles y registra solo pruebas del producto propio. No sincronices registros de progreso entre repositorios ni traslades decisiones de despliegue. No se necesita consultar el historial externo para seleccionar una tarea.

Para añadir una tarea en una revisión exclusiva del registro, usa un ID `AG-` único, `title`, `acceptance`, `dependsOn` y `status` igual a `pending`. Colócala en el orden deseado, enlaza las dependencias afectadas y conserva las evidencias existentes. Incrementa la revisión y verifica el grafo y las pruebas. La tarea de conciliación no acredita por sí misma implementaciones ni aceptación comercial.
