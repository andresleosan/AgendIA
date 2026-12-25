# Independencia de AgendIA

AgendIA es el producto de citas. Sarin Bot es la mascota y el asistente web. ALS Dev Studio conserva el crédito de desarrollo. La identidad, los permisos, las reservas, el soporte y la cuota del asistente del perfil propio pertenecen a AgendIA. Cada negocio conserva su nombre, contacto y horarios.

## Estado y límites

El propietario autorizó crear recursos vacíos en sus cuentas actuales. Se verificaron D1 `agendia-data` con cero tablas de usuario y R2 `agendia-files` con cero objetos. Las migraciones y los marcadores de protocolo se ensayaron únicamente en local. No se copiaron cuentas, comprobantes, permisos, archivos, reservas ni datos de Sarin.

Google Cloud rechazó crear el proyecto Firebase por cuota. Para reanudar se necesita [ampliar el límite de proyectos](https://support.google.com/cloud/answer/6330231) o elegir un proyecto vacío y exclusivo autorizado por el propietario. No se asignó ningún administrador real. La línea propia de WhatsApp y la importación de datos están diferidas.

El tráfico público continúa en la configuración de transición. Los negocios que existen allí seguirán en el sistema anterior al arrancar la nueva base vacía. No hay sincronización ni escrituras dobles. Comunicar este efecto antes de decidir el cambio de tráfico.

| Componente | Perfil independiente preparado | Transición publicada |
| --- | --- | --- |
| Pages | `wrangler.agendia.jsonc`, solo `AGENDIA_WEB` y `AGENDIA_API` | `wrangler.jsonc`, interfaz y servicio anterior |
| Interfaz | `agendia-web` con Firebase propio, incluye el panel protegido | Interfaz sin acceso al panel propio por Pages |
| API | `cloudflare/wrangler.agendia-api.jsonc`, Worker privado y `Dockerfile.api` | Servicio existente, sin cambios desde este repo |
| Datos | `AGENDIA_DB` y `AGENDIA_FILES` exclusivos, sin acceso alternativo a Firestore | Siguen en el servicio anterior |
| Administración | `/admin/agendia`, UID verificado de AgendIA | Conserva su sistema de permisos anterior |

El gateway rechaza configuraciones mezcladas y rutas no permitidas. La UI no contiene la API ni secretos. El contenedor de API carece de interfaz y rutas del Hub, webhooks, procesos internos o WhatsApp. Las llamadas a D1 y R2 pasan por el canal privado `agendia-data.internal`. El adaptador del protocolo conserva algunos nombres históricos dentro del proceso. Sus valores proceden exclusivamente de los bindings propios. Si falta la identidad de AgendIA, la API queda cerrada.

## Preparación sin tráfico

1. Consultar [el plan local](implementation/agendia/PLAN.md) y ejecutar las [comprobaciones de datos](agendia-datos.md) en un entorno de pruebas. `pnpm run data:check` usa Miniflare efímero. `pnpm run data:init --quota` trabaja únicamente sobre D1 local y registra evidencia del escritor.
2. Cuando haya cupo, crear el proyecto Firebase vacío, habilitar el acceso de Google y registrar la aplicación web y su origen. Usar las cuatro variables públicas de Firebase de ese proyecto en una compilación aislada de UI. El ID de proyecto, el emisor y la audiencia deben coincidir en los dos servicios. No utilizar datos de la cuenta de servicio en la compilación de UI.
3. Configurar el proyecto del Worker en `AGENDIA_FIREBASE_PROJECT_ID`. El identificador se deja vacío hasta verificar el destino. Proveer `AGENDIA_FIREBASE_CLIENT_EMAIL` y `AGENDIA_FIREBASE_PRIVATE_KEY` mediante secretos de la API con permisos mínimos para verificar usuarios y revocaciones. Usar una `AGENDIA_SUPPORT_KEY` independiente de 32 bytes aleatorios codificados en base64. La bandeja voluntaria del negocio necesita otra clave propia de 32 bytes aleatorios en base64, `AGENDIA_INBOX_KEY_BASE64`, solo en la API. Sin ella queda inaccesible. Antes de ofrecerla, acordar y verificar el mantenimiento descrito en la [validación local](implementation/agendia/validacion-local.md). La opción de chat con `AGENDIA_DEEPSEEK_API_KEY` no debe activarse con credenciales compartidas. Ningún proveedor externo fue habilitado en esta separación.
4. El propietario debe iniciar sesión con su cuenta actual en el proyecto nuevo. Verificar en ese proyecto el proveedor, correo confirmado, estado habilitado y UID del titular antes de configurar `AGENDIA_ADMIN_UID`. La cuenta que maneja la consola de Google Cloud y el usuario de Firebase Auth son registros distintos. No usar el UID de Sarin ni conceder permisos al primer usuario. Probar 401 sin sesión, 403 con otra cuenta y el panel con la cuenta verificada.
5. El panel permite consultar negocios y comprobantes, revisar pagos, clasificar reservas y responder en la bandeja web. Las listas muestran hasta 500 registros por consulta. Configurar los medios de pago solo cuando el titular confirme los datos que verán los negocios. Los permisos de cuenta, negocio y soporte se versionan por separado. Los comprobantes históricos de consentimiento conservan sus huellas.
6. Validar ambos contenedores y los bindings antes de cualquier publicación. Para la inicialización remota se necesita un candidato revisado y evidencia propia de D1 sin otros escritores. No copiar la evidencia del ensayo local. Probar el arranque sin datos heredados. No ejecutar envíos, migraciones ni cambios de tráfico con la autorización de crear recursos vacíos.

## Publicación y reversión

El workflow de transición mantiene su alcance anterior y un push a `main` puede publicar esa interfaz. El comando `node scripts/deploy-agendia.mjs` sin parámetros valida exclusivamente ese alcance. El despliegue automático actual todavía no publica el perfil independiente. Para AG-LIVE hay que sustituir la validación de transición por una que solo acepte el Firebase y los bindings del perfil propio, publicar la API privada antes de abrirle tráfico, probar la imagen de UI con ese mismo proyecto y verificar el SHA. Conservar los artefactos anteriores.

Antes de cambiar el tráfico definir una ventana sin escrituras y un punto de reversión. Si se detecta un error antes de admitir nuevas reservas, restaurar juntos gateway e interfaz anteriores. Si entraron escrituras nuevas, detener la admisión, preservar la nueva base y conciliar con autorización antes de volver a abrir. No activar dos emisores ni repetir recordatorios o cobros.

## Continuidad

La [skill local](../.agents/skills/avanzar/SKILL.md) lee únicamente el registro de este repositorio. La [conciliación](implementation/agendia/conciliacion.md) documenta las funciones ya incorporadas y el trabajo de citas por completar. Los cambios de AgendIA no requieren instalar o actualizar otro repositorio.
