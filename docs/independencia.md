# Independencia de AgendIA

AgendIA es el producto de citas. Sarin Bot es la mascota y el asistente web. ALS Dev Studio conserva el crédito de desarrollo. La identidad, los permisos, las reservas, el soporte y la cuota del asistente del perfil propio pertenecen a AgendIA. Cada negocio conserva su nombre, contacto y horarios.

## Estado y límites

El sitio independiente está activo en `agendia-als.pages.dev`. D1 `agendia-data` partió sin tablas de usuario. Tras el arranque se verificó su integridad en revisión 2, con dos documentos técnicos y sin registros comerciales. R2 `agendia-files` se comprobó vacío. No se copiaron cuentas, comprobantes, permisos, archivos, reservas ni datos de Sarin.

El proyecto Firebase `agendia-als` se creó en la organización autorizada, con la facturación desactivada. Se registró `AgendIA Web` y se activó el acceso con Google. La única cuenta se creó al iniciar sesión con la identidad del titular. El UID de ese proyecto identifica al administrador en el perfil aislado de la API. La línea propia de WhatsApp y la importación de datos están diferidas.

La transición sigue en su propia URL. El nuevo sitio parte de cero. No hay sincronización ni escrituras dobles.

| Componente | Perfil independiente publicado | Transición publicada |
| --- | --- | --- |
| Pages | `wrangler.agendia.jsonc`, solo `AGENDIA_WEB` y `AGENDIA_API` | `wrangler.jsonc`, interfaz y servicio anterior |
| Interfaz | `agendia-web-als` con Firebase propio, incluye el panel protegido | Interfaz sin acceso al panel propio por Pages |
| API | `cloudflare/wrangler.agendia-api.jsonc`, Worker privado y `Dockerfile.api` | Servicio existente, sin cambios desde este repo |
| Datos | `AGENDIA_DB` y `AGENDIA_FILES` exclusivos, sin acceso alternativo a Firestore | Siguen en el servicio anterior |
| Administración | `/admin/agendia`, UID verificado de AgendIA | Conserva su sistema de permisos anterior |

El gateway rechaza configuraciones mezcladas y rutas no permitidas. La UI no contiene la API ni secretos. El contenedor de API carece de interfaz y rutas del Hub, webhooks, procesos internos o WhatsApp. Las llamadas a D1 y R2 pasan por el canal privado `agendia-data.internal`. El adaptador del protocolo conserva algunos nombres históricos dentro del proceso. Sus valores proceden exclusivamente de los bindings propios. Si falta la identidad de AgendIA, la API queda cerrada.

## Verificación del 25 de diciembre de 2026

La [página de AgendIA](https://agendia-als.pages.dev) y ambos servicios privados corresponden al [candidato 0107fae](https://github.com/andresleosan/AgendIA/commit/0107fae95e37f8b6f5592b26f2b7cdb473807591). El [CI del candidato](https://github.com/andresleosan/AgendIA/actions/runs/51753017195) terminó correctamente y omitió la entrega automática de la transición. El proyecto de Pages anterior y su Worker conservaron sus versiones.

- Se comprobó un único escritor de D1 antes de abrir el sitio. Las dos migraciones y los protocolos de reservas y cuota se verificaron en la base nueva. La evidencia de cuota se conserva en privado.
- Se verificaron catorce respuestas del sitio público. La sesión y los datos administrativos exigen autenticación. El origen anterior recibió 403 y las rutas de WhatsApp y de identidad interna devolvieron 404.
- La cuenta verificada del titular inició sesión con Google en el [panel administrativo](https://agendia-als.pages.dev/admin/agendia). Se consultaron las listas de negocios y comprobantes vacías y se cerró la sesión. No se aceptaron términos comerciales ni se crearon reservas de prueba en el sitio público.
- Las pruebas locales de aplicación registraron 5.442 casos correctos y 114 omitidos. La auditoría no detectó vulnerabilidades conocidas. Los ensayos con cuentas sin privilegios se hicieron localmente. No se creó una segunda cuenta en producción.
- La política de Google impide crear claves de cuentas de servicio. Se usa [OIDC de Cloudflare](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/) y federación de identidades de Google. El chat con proveedor externo y WhatsApp no se activaron en esta entrega.

## Verificación de acceso de AG-CLOUD

El 25 de diciembre de 2026 se probó el cliente web de AgendIA en un origen local temporal. Se verificaron el proveedor de Google, la coincidencia con el titular, el correo confirmado y la cuenta habilitada. El SDK Admin comprobó la firma, la revocación, la audiencia `agendia-als` y el emisor `https://securetoken.google.com/agendia-als`. La ruta de sesión devolvió 401 sin credenciales. Antes de asignar el UID, el control de administrador devolvió 403. Con el UID comprobado, la sesión devolvió 200 con el ámbito de AgendIA y se permitió el acceso administrativo. La prueba terminó cerrando la sesión y retirando el origen temporal.

Los archivos locales `.env.agendia-web.local` y `.env.agendia-api.local` se cargan por separado y quedan excluidos de Git y de ambas imágenes. La interfaz recibe solo los cuatro valores públicos de la aplicación. El perfil local de la API identifica el proyecto y al administrador. Para ejecutarlo en modo ADC hacen falta credenciales autorizadas en el entorno. La prueba usó la sesión de la CLI de Firebase en memoria. No se guardaron tokens ni se descargaron claves de servicio.

En el cierre de AG-CLOUD los destinos de prueba fueron locales. Se comprobaron la configuración del gateway independiente y las imágenes de ambos servicios. El nombre `agendia-web` ya corresponde a una interfaz publicada. La API privada `agendia-api` aún no se había desplegado. Ninguno de los dos recibió tráfico de prueba.

## Publicación en el nuevo sitio

La dirección autorizada para el perfil independiente es `https://agendia-als.pages.dev`. Su creación no cambia dominios, datos ni rutas de `agendia-app`. No hay ventana de migración entre los sitios. Cada uno mantiene su propia identidad y enlaces. Las reservas antiguas siguen en la dirección anterior.

1. Validar el SHA en `main`, comprobar el CI y omitir la entrega automática de transición con `[skip deploy]`. El workflow anterior sigue separado. No ejecutar `deploy-agendia.mjs --deploy` para publicar el perfil propio. Verificar `node scripts/agendia-independent.mjs` y el ensayo de las dos imágenes. Compilar desde el mismo SHA con la revisión en `AGENDIA_SOURCE_SHA`. Al preparar la API para Wrangler, usar un directorio de compilación aparte con `Dockerfile.api` como `Dockerfile` y `Dockerfile.api.dockerignore` como `.dockerignore`. Wrangler usa el nombre de archivo por defecto al construir y la interfaz necesita exclusiones diferentes.
2. Mantener el nuevo Pages cerrado. Publicar primero el Worker privado de API y comprobar el ID de su versión. Usar el binding OIDC con el emisor de la cuenta de Cloudflare, la audiencia de `agendia-workers/providers/agendia-api` y las condiciones de ejecución desplegada y sujeto del Worker exacto. El único permiso de la cuenta de servicio dedicada es `firebaseauth.users.get`. La API recibe el UID verificado como secreto y usa claves independientes para soporte y bandeja. No activar mensajería, servicios de pago, mantenimiento o chat con credenciales de terceros.
3. Verificar los bindings de la [configuración independiente](../cloudflare/README.md), D1 sin escritores adicionales, R2 vacío y la identidad de Google. Para el primer arranque, aplicar el [procedimiento de datos](agendia-datos.md) y preservar la evidencia privada de cuota. No reutilizar evidencia local ni repetir la inicialización tras abrir tráfico.
4. Publicar la interfaz privada con los cuatro valores públicos de Firebase que valida `publicFirebase`. Para Pages generar el directorio aislado con `stagePages` de `scripts/agendia-independent.mjs`. Desplegar desde ese directorio con el proyecto `agendia-als`, la rama `main` y el mismo SHA. Verificar el origen, la identidad de los dos servicios, salud y permisos. Los pagos requieren los datos aprobados por el titular y la bandeja voluntaria requiere el mantenimiento documentado antes de ofrecerse.
5. Si el candidato falla, cerrar solo la nueva dirección mediante `stagePages(parent, true)`, que devuelve mantenimiento 503. En entregas posteriores se puede volver al conjunto verificado anterior del mismo perfil. Si hay escrituras nuevas, preservar los datos y conciliar antes de reabrir. Nunca redirigir al otro proyecto como mecanismo de recuperación.

## Continuidad

La [skill local](../.agents/skills/avanzar/SKILL.md) lee únicamente el registro de este repositorio. La [conciliación](implementation/agendia/conciliacion.md) documenta las funciones ya incorporadas y el trabajo de citas por completar. Los cambios de AgendIA no requieren instalar o actualizar otro repositorio.
