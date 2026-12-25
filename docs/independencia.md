# Independencia de AgendIA

AgendIA es el producto de citas. Sarin Bot es la mascota y el asistente web. ALS Dev Studio conserva el crédito de desarrollo. La identidad, los permisos, las reservas, el soporte y la cuota del asistente del perfil propio pertenecen a AgendIA. Cada negocio conserva su nombre, contacto y horarios.

## Estado y límites

El propietario autorizó crear recursos vacíos en sus cuentas actuales. Se verificaron D1 `agendia-data` con cero tablas de usuario y R2 `agendia-files` con cero objetos. Las migraciones y los marcadores de protocolo se ensayaron únicamente en local. No se copiaron cuentas, comprobantes, permisos, archivos, reservas ni datos de Sarin.

El proyecto Firebase `agendia-als` se creó en la organización autorizada, con la facturación desactivada. Se registró `AgendIA Web` y se activó el acceso con Google. La única cuenta se creó al iniciar sesión con la identidad del titular. El UID de ese proyecto identifica al administrador en el perfil aislado de la API. La línea propia de WhatsApp y la importación de datos están diferidas.

El tráfico público continúa en la configuración de transición. Los negocios que existen allí seguirán en el sistema anterior al arrancar la nueva base vacía. No hay sincronización ni escrituras dobles. Comunicar este efecto antes de decidir el cambio de tráfico.

| Componente | Perfil independiente preparado | Transición publicada |
| --- | --- | --- |
| Pages | `wrangler.agendia.jsonc`, solo `AGENDIA_WEB` y `AGENDIA_API` | `wrangler.jsonc`, interfaz y servicio anterior |
| Interfaz | `agendia-web` con Firebase propio, incluye el panel protegido | Interfaz sin acceso al panel propio por Pages |
| API | `cloudflare/wrangler.agendia-api.jsonc`, Worker privado y `Dockerfile.api` | Servicio existente, sin cambios desde este repo |
| Datos | `AGENDIA_DB` y `AGENDIA_FILES` exclusivos, sin acceso alternativo a Firestore | Siguen en el servicio anterior |
| Administración | `/admin/agendia`, UID verificado de AgendIA | Conserva su sistema de permisos anterior |

El gateway rechaza configuraciones mezcladas y rutas no permitidas. La UI no contiene la API ni secretos. El contenedor de API carece de interfaz y rutas del Hub, webhooks, procesos internos o WhatsApp. Las llamadas a D1 y R2 pasan por el canal privado `agendia-data.internal`. El adaptador del protocolo conserva algunos nombres históricos dentro del proceso. Sus valores proceden exclusivamente de los bindings propios. Si falta la identidad de AgendIA, la API queda cerrada.

## Verificación de acceso de AG-CLOUD

El 25 de diciembre de 2026 se probó el cliente web de AgendIA en un origen local temporal. Se verificaron el proveedor de Google, la coincidencia con el titular, el correo confirmado y la cuenta habilitada. El SDK Admin comprobó la firma, la revocación, la audiencia `agendia-als` y el emisor `https://securetoken.google.com/agendia-als`. La ruta de sesión devolvió 401 sin credenciales. Antes de asignar el UID, el control de administrador devolvió 403. Con el UID comprobado, la sesión devolvió 200 con el ámbito de AgendIA y se permitió el acceso administrativo. La prueba terminó cerrando la sesión y retirando el origen temporal.

Los archivos locales `.env.agendia-web.local` y `.env.agendia-api.local` se cargan por separado y quedan excluidos de Git y de ambas imágenes. La interfaz recibe solo los cuatro valores públicos de la aplicación. El perfil local de la API identifica el proyecto y al administrador. Para ejecutarlo en modo ADC hacen falta credenciales autorizadas en el entorno. La prueba usó la sesión de la CLI de Firebase en memoria. No se guardaron tokens ni se descargaron claves de servicio.

Los destinos de prueba fueron locales. Se comprobaron la configuración del gateway independiente y las imágenes de ambos servicios. El nombre `agendia-web` ya corresponde a una interfaz publicada. La API privada `agendia-api` aún no se ha desplegado. Ninguno de los dos recibió tráfico de prueba.

## Preparación antes de una publicación autorizada

1. Consultar [el plan local](implementation/agendia/PLAN.md) y ejecutar las [comprobaciones de datos](agendia-datos.md) en un entorno de pruebas. `pnpm run data:check` usa Miniflare efímero. `pnpm run data:init --quota` trabaja únicamente sobre D1 local y registra evidencia del escritor.
2. Autorizar el origen definitivo en Firebase Authentication y compilar la UI con los cuatro valores públicos de `AgendIA Web`. Verificar que el ID de proyecto, el emisor y la audiencia coincidan en los dos servicios. No utilizar datos de la cuenta de servicio en la compilación de UI.
3. El perfil independiente del Worker fija `AGENDIA_FIREBASE_PROJECT_ID` en `agendia-als`. Proveer `AGENDIA_FIREBASE_CLIENT_EMAIL` y `AGENDIA_FIREBASE_PRIVATE_KEY` mediante secretos de la API con permisos mínimos para verificar usuarios y revocaciones. Usar una `AGENDIA_SUPPORT_KEY` independiente de 32 bytes aleatorios codificados en base64. La bandeja voluntaria del negocio necesita otra clave propia de 32 bytes aleatorios en base64, `AGENDIA_INBOX_KEY_BASE64`, solo en la API. Sin ella queda inaccesible. Antes de ofrecerla, acordar y verificar el mantenimiento descrito en la [validación local](implementation/agendia/validacion-local.md). La opción de chat con `AGENDIA_DEEPSEEK_API_KEY` no debe activarse con credenciales compartidas.
4. Volver a comprobar el proveedor, correo confirmado, estado habilitado y UID del titular antes de configurar `AGENDIA_ADMIN_UID` como secreto del Worker de API. La cuenta que maneja la consola de Google Cloud y el usuario de Firebase Auth son registros distintos. No usar el UID de Sarin ni conceder permisos al primer usuario. Probar 401 sin sesión, 403 con otra cuenta y el panel con la cuenta verificada.
5. El panel permite consultar negocios y comprobantes, revisar pagos, clasificar reservas y responder en la bandeja web. Las listas muestran hasta 500 registros por consulta. Configurar los medios de pago solo cuando el titular confirme los datos que verán los negocios. Los permisos de cuenta, negocio y soporte se versionan por separado. Los comprobantes históricos de consentimiento conservan sus huellas.
6. Validar ambos contenedores y los bindings antes de cualquier publicación. Para la inicialización remota se necesita un candidato revisado y evidencia propia de D1 sin otros escritores. No copiar la evidencia del ensayo local. Probar el arranque sin datos heredados. No ejecutar envíos, migraciones ni cambios de tráfico con la autorización de crear recursos vacíos.

## Publicación y reversión

El workflow de transición mantiene su alcance anterior y un push a `main` puede publicar esa interfaz. El comando `node scripts/deploy-agendia.mjs` sin parámetros valida exclusivamente ese alcance. El despliegue automático actual todavía no publica el perfil independiente. Para AG-LIVE hay que sustituir la validación de transición por una que solo acepte el Firebase y los bindings del perfil propio, publicar la API privada antes de abrirle tráfico, probar la imagen de UI con ese mismo proyecto y verificar el SHA. Conservar los artefactos anteriores.

Antes de cambiar el tráfico definir una ventana sin escrituras y un punto de reversión. Si se detecta un error antes de admitir nuevas reservas, restaurar juntos gateway e interfaz anteriores. Si entraron escrituras nuevas, detener la admisión, preservar la nueva base y conciliar con autorización antes de volver a abrir. No activar dos emisores ni repetir recordatorios o cobros.

## Continuidad

La [skill local](../.agents/skills/avanzar/SKILL.md) lee únicamente el registro de este repositorio. La [conciliación](implementation/agendia/conciliacion.md) documenta las funciones ya incorporadas y el trabajo de citas por completar. Los cambios de AgendIA no requieren instalar o actualizar otro repositorio.
