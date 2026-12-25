# Conciliación de citas de AgendIA

La decisión de separar el producto asigna a **AgendIA** las reservas, sus datos, la administración y la experiencia de sus clientes y negocios. Sarin Bot sigue visible como mascota y asistente. El motor general del chatbot, sus cuentas y su línea de WhatsApp quedan fuera de este plan.

El único registro de avance es [tasks.json](tasks.json). Esta revisión de alcance no modifica el coordinador anterior ni supone que ese registro se haya retirado. No ejecutar tareas de AgendIA desde el antiguo coordinador. Los números de referencia ayudan a recuperar el contexto y no tienen estados que sincronizar.

## Evidencia de partida

- Se revisaron el coordinador de Fresha de Sarin Bot en la revisión 181, su historial hasta `6006f5e`, el contrato `plans/01-nucleo-restante.md` y los eventos de entrega. El evento de conciliación de interfaz remite a `0512395` de AgendIA. Se comparó el código local de AgendIA a partir de `60e5d8a`, incluidas las adaptaciones de separación en curso.
- La referencia histórica contiene 25 tareas pendientes del núcleo R1. La tabla agrupa sus contratos por comportamiento observable. No se copiaron tareas, cierres, autorizaciones ni estados de otros repositorios. Las rutas siguientes son locales a AgendIA.
- Las pruebas citadas identifican cobertura que conviene conservar. La presencia de un archivo, una entrega de interfaz o un resultado del servidor antiguo no demuestran que una ruta funcione en la API independiente.

## Qué conservar

| Referencia | Evidencia en AgendIA | Verificación que corresponde |
| --- | --- | --- |
| R0-PAGE, R0-QUOTA | [Mis citas](../../../src/components/client-appointments.tsx), [paginación](../../../tests/client-appointments-page-integration.test.tsx) y [cuota del chat](../../../tests/response-quota-chat.test.ts) | AG-API, AG-BOT y AG-QA comprueban sesión, reintentos, cuota única y reserva manual. |
| R0-POLICY, R1-S11 | En `0512395` se integraron la [declaración](../../../src/components/owner-booking-declaration.tsx), la [preferencia de correo](../../../src/components/client-external-reminder-preference.tsx) y el [panel del dueño](../../../src/components/owner-external-reminder-settings-panel.tsx). Hay [pruebas de recordatorios](../../../tests/external-reminder-booking.integration.test.ts). | AG-CONSENT y AG-SUPPORT comprueban identidad propia, baja, permiso y un solo emisor simulado. No volver a construir los formularios ni activar envíos. |
| R1-S08-01 a 03 | La secuencia histórica `baa4b8b`, `151b7a2`, `190f399`, `d822c36` y `c3d89c8` añadió reglas y resolvió el bloqueo de disponibilidad. El árbol local incluye [política](../../../src/lib/server/booking-time-rules.ts), [ofertas](../../../src/lib/server/waitlist-offers.ts) y [pruebas de disponibilidad](../../../tests/booking-time-availability.integration.test.ts). | AG-API y AG-ROUTES deben comprobar la política en los recorridos propios. Mantener las pruebas de hora límite, espera y ofertas. |
| A02.04, A02.06 y A06.09 | Existen [reprogramación](../../../src/lib/server/appointment-rescheduling.ts), [asistencia](../../../src/components/appointment-attendance-controls.tsx) y [bloqueo de cliente](../../../src/components/client-policy-controls.tsx). | AG-QA prueba que se conserva la referencia de la cita, se rechaza una ausencia prematura y se aplican restricciones del negocio. |

## Diferencias identificadas al separar las citas

Esta tabla conserva el punto de partida. Para consultar el resultado de la ejecución local, ver la [validación](validacion-local.md), las [ampliaciones de citas](ampliaciones-de-citas.md) y los estados del [registro](tasks.json).

El orden de estas filas conserva las dependencias del núcleo. Los nombres de la primera columna son referencias históricas. Cada entrega se prueba en `agendia-api` y `agendia-web` según corresponda.

| Origen | Diferencia comprobada | Entrega propia |
| --- | --- | --- |
| R1-S08-04 a 06 | La API registra los [plazos de la cita](plazos-de-cita.md), valida la política antes de confirmar y conserva los límites al reprogramar. La interfaz aún debe mostrar los plazos y permitir que el dueño edite la política. | AG-TERMS cubre la transacción y los reintentos. AG-DEADLINES cubre la edición y la revisión de las condiciones por el cliente antes del envío. |
| R1-S12-01 a 06 | La cancelación básica de cliente o dueño ya cambia el estado e invalida recordatorios. Falta revisar el motivo y recuperar la constancia privada de la operación exacta. | AG-CANCEL y AG-CANCEL-UI. Conservar la solicitud simple actual, evitar duplicados y separar bloqueos. |
| R1-S05-07 | El [modelo de asistencia](../../../src/lib/appointment-attendance.ts) permite marcar atención o ausencia. Quitar un resultado exige comprobar la revisión y el final reservado. | AG-ATTENDANCE. Verificar retirada, cancelación posterior, historial y respuesta tardía del recordatorio. |
| R1-S03-01 a 08 | El [soporte de plataforma](../../../src/components/platform-support-chat.tsx) y el chat personal atienden a otros destinatarios. Falta una bandeja voluntaria del negocio con acceso revocable. | AG-INBOX-DATA y AG-INBOX. Probar aislamiento, caducidad, toma por el dueño y reserva sin aceptar la conversación. |
| R1-MANUAL-01 a 07 | En la reserva ordinaria se asocia la identidad de cliente. Un bloqueo de calendario tampoco representa una cita atendible. | AG-MANUAL y AG-MANUAL-UI. Crear sin inventar una persona, respetar disponibilidad y recuperar la operación tras perder la respuesta. |

## Ampliaciones y límites

- **R2, agenda y catálogo.** Extender el [calendario](../../../src/components/owner-agenda-calendar.tsx) y la [espera](../../../src/components/owner-waitlist-workspace.tsx) con AG-AGENDA, AG-CATALOG, AG-CAPACITY y AG-WAIT. Agrupan vistas y estados, servicios y variantes, recursos, extras, paquetes, grupos, series y sincronización.
- **R3, personas y empresa.** AG-TEAM y AG-CLIENTS parten del [equipo](../../../src/components/business-team-workspace.tsx) y la [ficha](../../../src/components/owner-client-record-panel.tsx). Priorizan permisos, turnos, sedes, clientes, formularios y privacidad. Publicación avanzada, reseñas e historial de ventas requieren definir su alcance comercial antes de construirlos.
- **R4 y R5.** La caja del establecimiento, pagos, anticipos, inventario, nómina, promociones, campañas e integraciones externas son líneas futuras. No se asumen activas por tener una suscripción de plataforma. El soporte, los contratos y el asistente de reservas sí corresponden a la separación. WhatsApp y las llamadas quedan pendientes de decisión y línea propias.
- **Aceptación y entrega.** AG-RESTORE utiliza ejemplos generados para AgendIA. AG-QA cubre el producto local actual. AG-CLOUD verifica recursos propios y AG-LIVE requiere permiso de producción. Las campañas históricas de QA y publicación no se trasladan. El [plan](PLAN.md) recoge por qué AG-MIGRATE y AG-WA quedan fuera del lanzamiento.
