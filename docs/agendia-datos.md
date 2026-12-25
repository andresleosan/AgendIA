# Datos propios de AgendIA

El Worker `agendia-api` declara su almacenamiento en `cloudflare/wrangler.agendia-api.jsonc`. La API usa una base D1 y un bucket R2 exclusivos. La mascota y el asistente Sarin Bot funcionan con los permisos, negocios y cuotas de AgendIA. El asistente web no necesita un número de WhatsApp.

| Recurso | Binding | Uso |
| --- | --- | --- |
| D1 `agendia-data` | `AGENDIA_DB` | Negocios, usuarios, citas, políticas, consentimientos, soporte y cuotas |
| R2 `agendia-files` | `AGENDIA_FILES` | Imágenes de comprobantes y logotipos con referencias verificables en D1 |

El adaptador interno del protocolo de documentos conserva nombres de compatibilidad. Recibe exclusivamente los dos recursos de AgendIA. La configuración local rechaza recursos adicionales, conexiones remotas, destinos de vista previa y el directorio de migraciones heredado.

## Comprobar el almacenamiento sin dejar datos

Desde la raíz de AgendIA, con Node 24.22.1 y pnpm 11.23.0, ejecutar lo siguiente.

```sh
pnpm install --frozen-lockfile
pnpm run data:check
pnpm exec vitest run tests/agendia-data.test.ts tests/agendia-data-chat.test.ts
```

La comprobación crea D1 y R2 efímeros en Miniflare. Aplica las migraciones propias y ejecuta el protocolo de lectura y escritura del Worker. Comprueba la admisión de reservas, los plazos, la clasificación, las preferencias de recordatorios, los conflictos de revisión, la repetición de solicitudes y la reconstrucción de una imagen desde R2. Una ejecución correcta informa `integrity: "ok"` mediante `PRAGMA quick_check`, revisión 2 y un objeto de prueba.

La prueba de chat ejecuta `runSarinChat` en modo independiente con un negocio y consentimientos sintéticos. Simula el proveedor de inferencia, consulta los servicios y repite la solicitud antes y después del vencimiento de caché. Verifica una sola respuesta consumida, ninguna reserva de cuota pendiente y ninguna salida de WhatsApp. No requiere credenciales de proveedor, Firebase ni Cloudflare.

## Ensayar una restauración aislada

Ejecutar `pnpm exec vitest run tests/agendia-restore.test.ts` para reproducir AG-RESTORE. El ensayo usa dos instancias efímeras de Miniflare y un directorio de identidades simulado en memoria. Parte de recursos vacíos, crea un negocio, aprueba a un miembro del equipo y registra los permisos de un cliente, su cita, un recordatorio pendiente y un comprobante. Serializa el estado, incluidos el registro de operaciones de D1 y el archivo de R2, y cierra la instancia de origen.

El ensayo rechaza un archivo dañado y fuerza un fallo al final del lote de restauración de D1, después de cargar el objeto de R2. Comprueba que D1 revierte la transacción antes de reintentar. La segunda instancia debe recuperar los mismos datos, conservar el acceso del equipo y la preferencia de recordatorios del cliente, y rechazar el acceso del cliente a la agenda interna. Repetir la carga y la reserva debe dejar un archivo, una cita y el mismo recordatorio.

La prueba se limita a un historial sintético completo y pequeño. No ejecuta envíos externos, exportaciones de identidades reales ni recuperación de producción.

## Preparar una base local persistente

Detener cualquier servidor de desarrollo que esté escribiendo en la base local antes de inicializarla. Elegir un comando según las funciones que se vayan a probar.

| Comando | Resultado |
| --- | --- |
| `pnpm run data:init` | Aplica las migraciones locales e inicializa la admisión de reservas. |
| `pnpm run data:init --quota` | También habilita el protocolo de cuotas de respuestas en una instalación nueva. |

El script ejecuta Wrangler con `--local` y guarda el estado en `cloudflare/.wrangler/state/v3`. No admite destinos remotos. El estado de desarrollo conserva los cambios entre ejecuciones. Ambos comandos omiten los ejemplos de prueba y dejan la creación de usuarios y negocios al flujo de alta de AgendIA.

1. En una base de revisión cero, sin documentos ni historial de operaciones, se crea `serverSettings/bookingAdmissionProtocol` con versión 1, lector mínimo 2 y el SHA de Git local. El modo independiente exige este marcador. Cada negocio necesita su propia clasificación antes de admitir reservas.
2. Con `--quota`, el script verifica que solo exista el marcador de admisión y que corresponda a la primera revisión y la única operación. Registra que no hubo escritor anterior en esa instalación local y toma la hora UTC en milisegundos de la comprobación. Guarda la evidencia en `cloudflare/.wrangler/agendia-evidence/response-quota-<sha256>.json` y crea `serverSettings/responseQuotaProtocol` con versión 2, escritor mínimo 2, SHA local, hora y digest de la evidencia. La cuota se habilita antes de crear el primer negocio.
3. Los dos marcadores se insertan a través de `executeDataCommand` con revisión esperada. Al repetir el comando se validan los marcadores existentes y se conserva su versión original. Si se pide cuota, se comprueba además la integridad de la evidencia local. Sin marcador de cuotas, el chat rechaza nuevas reservas de consumo con `AI_QUOTA_PROTOCOL_NOT_READY`.

Ante `AGENDIA_NONEMPTY_WITHOUT_MARKER` o `AGENDIA_QUOTA_REQUIRES_NEW_DATABASE`, revisar la procedencia y el estado de la instalación. No borrar documentos ni sustituir marcadores para forzar el inicio.

## Migraciones y publicación

La secuencia independiente comienza en `cloudflare/migrations-agendia/0001_storage.sql` con documentos, referencias de archivos, revisiones y registro de operaciones. `0002_appointments.sql` agrega índices de agenda, asistencia, clientes, equipo, lista de espera, soporte, recordatorios y recuperación de cuotas. Los plazos y la clasificación usan documentos privados con esquema validado por la aplicación. El historial de migraciones de otro producto no se aplica a este almacenamiento.

Los comandos anteriores cubren únicamente desarrollo y pruebas. En producción se debe verificar la identidad de la base y del bucket de AgendIA, el candidato desplegado y el único escritor activo. La activación requiere su propia evidencia y un procedimiento explícito para los marcadores, con escrituras atómicas y revisión esperada. La hora, el digest y los marcadores locales solo acreditan la prueba local. No se deben copiar a producción ni importar datos de Sarin Bot.
