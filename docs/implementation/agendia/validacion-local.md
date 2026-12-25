# Aceptación local de la separación

Esta revisión cubre el árbol local de AgendIA sobre `60e5d8a`. El código de aplicación, el plan y las pruebas usan archivos del propio repositorio. La revisión de origen del selector solo consulta el repositorio de AgendIA.

## Recorridos y resultados

| Área | Qué se verificó |
| --- | --- |
| Cliente y propietario | Dos clientes piden la misma hora sin proveedor de IA. Una confirmación y su reintento dejan una sola cita. Cada cliente ve únicamente sus reservas. Solo el propietario puede reprogramar desde la agenda. El cliente puede consultar espera y cancelar. |
| Administración | Proyecto, audiencia, emisor, UID, correo verificado del administrador y revocación comprobados con tokens simulados. Las credenciales anteriores no autorizan el panel. Las revisiones concurrentes de destinos de pago no se sobrescriben. |
| Datos y recuperación | D1 y R2 locales, pruebas de revisión, integridad y aislamiento. Se ensayó una interrupción y una restauración sobre otro almacén temporal con un único archivo, una cita y un recordatorio. |
| Consentimiento y soporte | Huellas anteriores conservadas. No se infiere autorización de la nueva versión. Atención web, roles y revocación sin vincular una línea. Los contactos propios de los negocios se conservan. |
| Sarin Bot | Mascota y asistente de AgendIA. Una pregunta repetida al proveedor simulado consume una sola unidad de cuota. Se verificó la reserva manual sin proveedor. |
| Infraestructura | Pages, contenedores y Workers separados. Se probaron el origen de la petición, los métodos, las rutas permitidas y denegadas, el rechazo de bindings mezclados y el transporte privado hacia Miniflare. |

## Comprobaciones reproducibles

- `pnpm test --maxWorkers=4` pasó 5.167 pruebas en 360 archivos. Se omitieron 114 en 10 archivos, entre ellas pruebas con emuladores oficiales o proveedores en vivo.
- Tras ampliar pagos, transporte y recorridos, `pnpm exec vitest run tests/agendia- --maxWorkers=2` pasó 52 pruebas en 11 archivos. Los resultados se solapan con la suite general.
- `node --test pages-gateway/tests/*.test.mjs` pasó 14 pruebas. `pnpm --filter agendia-cloudflare-host run check` pasó 20 pruebas, los dos proyectos TypeScript y ambas simulaciones de publicación.
- `node --test .agents/skills/avanzar/scripts/*.test.mjs` pasó 10 pruebas. `pnpm audit --audit-level=high` no encontró vulnerabilidades conocidas. Pasaron las comprobaciones de tipos y la compilación de Next y Pages.
- Los comandos Docker del [README](../../../README.md) comprueban los dos servicios sin acceso a red. Para probar el perfil independiente en la interfaz se usaron los cuatro parámetros públicos de un proyecto ficticio. Si el constructor usa el controlador `docker-container`, añadir `--load` y comprobar la etiqueta recién construida antes de la prueba.

## Límites de esta verificación

La prueba de los recorridos combina pruebas de componentes, sesiones simuladas, contratos HTTP, servicios de dominio y almacenamiento real de Miniflare. Quedan fuera el inicio de sesión real del propietario, la activación de proveedores, los envíos externos, la inicialización del esquema remoto y el cambio de tráfico.

Se verificaron por lectura cero tablas de usuario en D1 y cero objetos en R2 remotos. Google rechazó la creación de Firebase por la cuota de proyectos. La [preparación pendiente](../../independencia.md) corresponde a AG-CLOUD. AG-LIVE requiere autorización posterior.

## Revisión local de citas del 25 de diciembre de 2026

Se consolidaron los recorridos de las citas sobre el árbol local de AgendIA. Los contratos de [plazos](plazos-de-cita.md) y [ampliaciones](ampliaciones-de-citas.md) describen los comportamientos comprobados y el desglose pendiente. Los resultados de aceptación no implican que las funciones estén publicadas.

### Comprobaciones de uso

| Recorrido | Comportamiento comprobable |
| --- | --- |
| Editar plazos | El dueño revisa y guarda la política por versión. El cliente revisa las condiciones vigentes. Si la política cambió se solicita una propuesta nueva. Un reintento conserva la fecha límite y actualiza la hora de referencia. |
| Cancelar una cita | La petición actual del cliente comprueba hora y revisión. Si el negocio movió la cita, la cancelación anterior no afecta el horario nuevo ni su recordatorio. Las peticiones antiguas de solo identificador siguen admitidas sin esa comprobación de versión. El dueño confirma el motivo de lista cerrada y puede recuperar su constancia privada. |
| Registrar llegada y asistencia | Después de la llegada no se ofrece reprogramar ni se admite ausencia. Una retirada de asistencia comprueba la revisión y el final reservado. La corrección conserva el historial y no vuelve a enviar recordatorios. |
| Dar de alta una cita presencial | La operación revisa recursos, precio, ocupación, política y cuota. No crea una identidad de cliente. No está disponible para reservas con formularios obligatorios, atención sensible o menores representados. Si se pierde la respuesta se consulta el comprobante. Tras un rechazo definitivo del reintento, la interfaz vuelve a ofrecer horarios solo cuando confirma que no hay alta ni envío en curso. |
| Archivar una oferta | El archivo queda restringido al dueño autorizado. Las citas anteriores conservan el margen de limpieza verificable. Se puede desactivar una estación usada por un servicio archivado. Antes de eliminarla se debe restaurar el servicio y reasignarlo. |
| Consultar la ficha | La consulta está vinculada a la cita y al negocio. Bloquear futuras reservas no borra los registros previos. Se probaron cuentas homónimas, consentimiento retirado y sustitución del dueño. |

### Retirar un resultado de asistencia (AG-ATTENDANCE)

Una vez concluido el servicio y su margen de preparación, el dueño puede elegir **Corregir resultado**, **Retirar resultado** y **Confirmar retiro**. La cita vuelve a **Pendiente de registrar**. Conserva el horario, sus condiciones y la marca anterior en el historial privado. El dueño puede registrar otro resultado o revisar una cancelación posterior. Si la marca antigua carece de historial verificable, la opción de retirarla no aparece.

- La [prueba de D1 local](../../../tests/appointment-attendance-d1.test.ts) comprueba que el servidor rechace una revisión atrasada, la pérdida del evento anterior y una cita sin referencia a sus eventos. Antes de escribir se verifica la misma página de historial que se usa para la revisión inicial, con hasta 20 resultados y un registro adicional para comprobar la continuidad.
- Las [pruebas del panel](../../../tests/appointment-attendance-ui.test.tsx) comprueban que una copia atrasada de la agenda no sustituya el retiro verificado. Cuando la agenda recibe una revisión nueva, el historial abierto se actualiza y el cerrado espera a que el dueño lo abra. Un fallo de lectura permite volver a consultar sin repetir la escritura.
- En la [prueba del recordatorio](../../../tests/agendia-attendance-clear.test.ts) se simula una aceptación tardía del proveedor después del retiro. El aviso queda invalidado y conserva un único intento incluso tras repetir la solicitud y cancelar la cita. No se envían mensajes reales.

En la revisión local del 25 de diciembre se ejecutaron por separado las ocho pruebas de restauración sintética y el resto de la suite. Las ocho pasaron. En el resto pasaron 5.429 pruebas, se omitieron 114 y falló una por reutilizar una cita con eventos anteriores al preparar otra prueba. Se aislaron los dos escenarios y se comprobó el rechazo de esa inconsistencia en [reprogramación](../../../tests/owner-rescheduling-d1.test.ts). La repetición abarcó las dos suites de D1 afectadas, con 31 pruebas aprobadas. También pasaron TypeScript y las compilaciones locales de Next y Pages.

### Bandeja voluntaria del negocio

La bandeja web es independiente del soporte de plataforma, de la conversación privada y de WhatsApp. El cliente elige abrirla. El dueño puede tomarla y cerrarla. El acuse simulado es local y no consume cuota de IA. El chat privado y la reserva siguen disponibles si el cliente no acepta la bandeja.

- Se necesita una clave exclusiva de 32 bytes aleatorios en base64 en `AGENDIA_INBOX_KEY_BASE64`, en el entorno de la API independiente. La comprobación local usa valores de prueba. Sin una clave válida el servidor devuelve 503. No se generó ni instaló una clave de producción.
- Cada conversación admite 60 mensajes cifrados y vence 24 horas después de abrirla. Para leerlos se verifican titular, negocio, política y permisos vigentes. Los cambios de dueño o permisos invalidan el acceso. La retirada del cliente borra la conversación y los mensajes. Las copias de recuperación excluyen esta bandeja.
- Vencido el plazo, el servidor rechaza el acceso aunque falte limpieza física. La función `purgeExpiredInboxThreads` elimina hilos y mensajes vencidos por negocio en lotes limitados. Los comprobantes de operación solo conservan referencias opacas, huellas y vencimiento. Antes de activar la bandeja hace falta programar la limpieza, definir la retirada de comprobantes y verificar ambos procesos. No se instaló un programador remoto.

### Resultado del árbol local

Las cifras corresponden a la ejecución completa posterior a las correcciones. Las comprobaciones focales de las tareas se solapan con ella.

| Comprobación | Resultado |
| --- | --- |
| `pnpm test --maxWorkers=4` | 5.430 pruebas aprobadas en 394 archivos, 114 omitidas en 10 archivos, ningún fallo. Incluye las ocho pruebas de restauración sintética, el emulador local de autenticación y los recorridos de D1 local. |
| `pnpm run typecheck`, `pnpm run build` y `pnpm run build:pages` | Comprobación de tipos, compilación de Next y verificación de los 45 archivos públicos de la portada correctas. |
| `node --test .agents/skills/avanzar/scripts/*.test.mjs pages-gateway/tests/*.test.mjs` | 28 pruebas correctas. |
| `pnpm --filter agendia-cloudflare-host run check` | 21 pruebas, compilaciones de tipos y dos simulaciones locales correctas. |
| `pnpm audit --audit-level=high` | Sin vulnerabilidades conocidas en la auditoría de dependencias. |
| Imágenes con `Dockerfile` y `Dockerfile.api` | 13 comprobaciones en la interfaz y 15 en la API con `scripts/smoke-agendia-image.mjs`, contenedores sin red y sin credenciales reales. |

En Windows, el ensayo de restauración necesita el punto de entrada JavaScript de pnpm 11.23.0. Se admite `dist/pnpm.mjs` junto a `pnpm.exe` y `pnpm.mjs` en PATH, conservando la comprobación estricta de versión. Para esta ejecución se incluyó en PATH el directorio de ese módulo de la instalación local. Node 24.22.1 emitió una advertencia de tipo de módulo al cargar `shared/admin-payment-actions.ts` y continuó con la prueba.

La revisión no consultó ni cambió los datos de producción. En ese momento seguía pendiente un proyecto Firebase exclusivo. La [verificación posterior de AG-CLOUD](../../independencia.md#verificación-de-acceso-de-ag-cloud) documenta el acceso con Google, la comprobación del administrador y la separación entre los destinos locales y los publicados. AG-LIVE queda sin ejecutar. Se conservan aplazadas la importación y la línea propia de WhatsApp.
