# Ampliaciones de citas de AgendIA

Este documento concreta las decisiones de [R2 y R3](conciliacion.md). El [plan](PLAN.md) distingue las pruebas de aceptación locales de la habilitación comercial. Los ejemplos usan cuentas, horarios y negocios sintéticos.

## Agenda y catálogo

La agenda del dueño conserva en el navegador la vista diaria o semanal y el filtro de persona o estación para cada combinación de cuenta y negocio. Una llegada se registra el día de la cita según la hora de Bogotá. Al registrar la llegada se impide reprogramar o declarar una ausencia incompatible. Las respuestas de otro usuario o de una revisión anterior no deben cambiar lo que ve la cuenta actual.

El dueño puede definir la categoría, duración, precio, preparación y recursos de un servicio. Para ofrecer, por ejemplo, corte con peinado, crea otra opción con identificador propio, tiempo total y precio total. Editarla después no cambia el corte original. El cliente elige una oferta completa. No hay un carrito de extras acumulables.

Archivar quita la oferta de nuevas reservas. Se guarda al menos un servicio activo con un recurso utilizable. El archivo es privado. Al restaurar se comprueban la revisión y los recursos actuales. Repetir una operación ya aplicada devuelve el catálogo vigente aunque después se haya deshecho. La cita conserva su importe, duración y fin reservado. Si falta el fin reservado en una cita antigua, el cálculo de ocupación puede consultar el margen del servicio archivado.

## Capacidad en paquetes, grupos y series

El [modelo de aceptación](../../../src/lib/capacity-preview.ts) opera sobre una copia en memoria de un negocio. Recibe ocurrencias ya expandidas y ventanas efectivas, con instantes en milisegundos. El servidor de reservas ordinarias no invoca este modelo. La [prueba de capacidad](../../../tests/agendia-capacity-preview.test.ts) comprueba la operación completa antes de avanzar una revisión.

| Caso | Resultado esperado |
| --- | --- |
| Una sala está ocupada de 09:00 a 09:30 y se limpia 15 minutos | La siguiente reserva en esa sala empieza como pronto a las 09:45. A esa hora ya no hay solape. |
| Un tramo requiere sala y equipo, con uno de los dos bloqueado | Se rechaza el paquete entero. No queda reservado el primer tramo. |
| Dos servicios consecutivos usan recursos distintos | El segundo puede empezar al terminar el primero. La limpieza sigue ocupando el primer recurso. |
| Un grupo admite cuatro personas y la sala tres | Con dos plazas ocupadas queda una. Solo se comparte sesión si coinciden identificador, servicio, inicio, fin, preparación, aforo y conjunto de recursos. |
| Se mueve una cita de una serie | Se desplazan juntos sus tramos. Las demás citas conservan su hora. Si la nueva posición choca se conserva el original. |
| El dueño acorta el turno | Se rechaza si corta una ocupación o su margen. Un cambio válido invalida las simulaciones de la revisión anterior. |

### Construcción pendiente antes de ofrecer estas modalidades

1. Versionar el catálogo compuesto y las reglas de recurrencia. Limitar horizonte y número de ocurrencias y mostrar fechas exactas en la zona del negocio. Distinguir una excepción de un cambio de toda la serie.
2. Resolver apertura, turnos, ausencias, plazos y bloqueos por recurso y fecha. Calcular el aforo más restrictivo incluyendo las reservas simples actuales.
3. Reservar en una transacción con revisión vigente y comprobante de petición única. Comprobar carreras por la última plaza y recuperar un fallo intermedio sin dejar bloqueos. Al cancelar, liberar solo las plazas correspondientes.
4. Presentar el detalle completo de recursos, precio, tiempo y cambios afectados. Verificar confirmación, reprogramación, cancelación, recordatorios y restauración en D1 local antes de abrir la función.

## Lista de espera y calendario

La [recomendación de espera](../../../src/lib/server/waitlist-priority.ts) facilita al dueño la decisión sobre una plaza concreta. Solo admite al titular actual del negocio con consentimiento de cuenta vigente. Examina una página en orden de creación y desempata con el identificador de entrada. Si la página se agota con un cursor pendiente, se debe consultar la siguiente. La revisión manual no altera la prioridad.

Se excluyen solicitudes caducadas, suspendidas o sin disponibilidad para la fecha, recurso y servicio solicitados. La primera versión solo recomienda solicitudes para uno mismo. Evita duplicar una oferta activa o repetir el último horario ofrecido a la misma solicitud. La recomendación no bloquea la plaza. El dueño confirma la oferta por la operación existente, que vuelve a comprobar revisiones y disponibilidad. Una oferta vence al llegar a su hora límite.

El [calendario de prueba](../../../src/lib/server/waitlist-calendar.ts) refleja ocupación en una sola dirección y solo por invocación explícita. Después de confirmar la transacción se envían al simulador una clave opaca, la revisión, el identificador opaco de recurso y el intervalo con preparación. La cancelación retira el intervalo y deja constancia para descartar respuestas tardías. Una reprogramación conserva la clave. No se transmiten nombres, contacto, motivos, respuestas ni invitaciones. El estado dura lo que dura la instancia local.

Las [pruebas con D1 local](../../../tests/agendia-waitlist-calendar.test.ts) comprueban el último cupo ante dos aceptaciones, un único consumo, el vencimiento exacto, el cambio de turno y los reintentos. Antes de conectar un calendario real faltan la vista de revisión, permiso por calendario, credenciales propias, entrega persistente con reintentos, conciliación, desconexión y una prueba de borrado. Ninguna sincronización en segundo plano está habilitada.

## Turnos, sedes y permisos

La unidad de aislamiento actual es el negocio. Cada asignación del equipo pertenece a un negocio y a un recurso activo. Un recurso con el mismo identificador en otro negocio no concede acceso. Las pruebas separan negocios independientes. Todavía no existe un selector de varias sedes dentro del mismo negocio.

| Perfil | Puede hacer | Límite |
| --- | --- | --- |
| Dueño actual | Gestionar horarios, aprobar o revocar al equipo y administrar su agenda | No adquiere por ello una sesión de miembro ni acceso a negocios ajenos. |
| Miembro con rol `own_agenda_viewer` | Consultar la agenda mínima del recurso asignado entre hoy y los próximos 31 días | Sin nombres, contacto, motivo del bloqueo, expedientes, precios, reservas en nombre ajeno ni edición. |
| Administración de plataforma | Administrar las funciones habilitadas de la plataforma | El cargo por sí solo no permite consultar agendas de equipo o modificar asignaciones del dueño. |
| Cliente | Elegir horas ofrecidas y gestionar sus citas autorizadas | No consulta turnos privados, otras citas ni motivos de ausencia. |

La [agenda delegada](../../../src/lib/server/team-agenda.ts) comprueba en cada lectura la relación vigente, el dueño, el recurso y los consentimientos. Solo admite la política general sin menores representados. Revocar el acceso, cambiar de dueño o desactivar el recurso impide otra lectura. Revocar el acceso no borra la cita ni implica por sí mismo que el recurso haya dejado de trabajar. El dueño debe registrar su ausencia o desactivarlo cuando corresponda.

Se intersectan las horas comunes con el turno individual o la excepción del día. Se restan cierres y ausencias y se exige que el servicio completo con preparación quepa en un solo intervalo. Los cierres parciales de una persona no bloquean a las demás. La [prueba de turnos](../../../tests/agendia-team-shifts.test.ts) verifica lectura y revocación por el dueño, propuestas fuera de horario, los límites exactos de la ausencia y el archivo del recurso.

Para incorporar varias sedes en un mismo negocio se necesita un identificador de sede en recursos, asignaciones, turnos y reservas. La sede debe pertenecer al negocio y estar activa en cada consulta y confirmación. Después se deben conciliar los turnos de una persona que comparte sedes, impedir solapes entre ellas y conservar la sede histórica al archivarla. Por último se deberá probar el cambio de sede con sesiones abiertas, invalidar los datos anteriores y exigir una nueva autorización para otra asignación. Hasta entonces una sede no se deduce del nombre del profesional.

## Ficha y directorio de clientes

La [ficha vigente](../../../src/lib/server/owner-client-record.ts) se abre desde una cita del mismo negocio. El servidor comprueba quién es el dueño en la lectura, la cita de origen y la identidad exacta del cliente. La búsqueda se limita al identificador de negocio y al UID de la cuenta verificada. Una reserva manual sin cuenta no crea una identidad. La paginación muestra hasta 20 filas de citas indexadas, ordenadas por inicio e identificador. Si cambia la referencia de página, se debe volver a consultar.

La [prueba de aislamiento](../../../tests/agendia-client-isolation.test.ts) guarda citas sintéticas de dos personas con iguales nombre, móvil y correo. Además, repite el identificador de una cita en otro negocio. Comprueba el rechazo de lecturas cruzadas y del antiguo dueño, tanto como la conservación de la ficha mínima tras un bloqueo o una retirada de consentimiento. Una baja impide nuevas reservas bajo el permiso retirado. No elimina las citas anteriores ni afecta al consentimiento de otro negocio.

La vista resume fecha, hora, estado, recurso y clase de beneficiario. Excluye campos de contacto, importes, motivos privados, respuestas de formularios, nombres de menores y comprobantes de representación. El cliente usa sus propias citas. La vista del equipo y la administración de plataforma no conceden acceso al directorio del dueño.

### Alcance pendiente para el directorio

| Área | Regla de construcción | Prueba antes de habilitar |
| --- | --- | --- |
| Directorio | Índice privado por negocio y UID, con procedencia verificable. Limitar búsqueda y paginación a ese negocio. | Un cambio de dueño o de negocio invalida la selección, el cursor y cualquier respuesta tardía. |
| Duplicados | Agrupar solo la misma identidad verificada en el mismo negocio. Mantener personas homónimas separadas. Para corregir vínculos exigir revisión, trazabilidad y reversión. | Igual teléfono, correo o nombre no fusiona cuentas. Una cita presencial sin titular comprobado queda separada. |
| Formularios | Versionar preguntas y finalidad para cada cita. Mostrar solo las respuestas autorizadas en la vista específica. | Cambiar las preguntas no reinterpreta respuestas antiguas. Ni listados ni calendarios contienen texto libre. |
| Archivos | Almacenar en un espacio privado del negocio con autorización por objeto. Limitar tipo y tamaño, verificar contenido y registrar acceso y vencimiento. | Rechazar archivos y enlaces caducados o de otra cuenta. Comprobar retirada y borrado sin romper el historial mínimo. |
| Derechos sobre los datos | Verificar al solicitante y su relación con el negocio. Separar consulta, exportación, rectificación, retirada y supresión. Registrar la resolución y la retención justificada de cada categoría. | Ninguna exportación incluye datos de terceros. Una corrección conserva la trazabilidad de la cita. Una baja no se revierte al restaurar copias. |

Primero se debe construir el índice y verificar acceso y rectificación. Después se incorporarán formularios y adjuntos de manera independiente, con sus propios controles de retención, recuperación y borrado. No se activaron estas ampliaciones ni se importaron fichas reales.
