# Workers privados de AgendIA

Cada sitio de Pages usa su propio Worker de interfaz. Las configuraciones de esta tabla son relativas a la carpeta `cloudflare/`.

| Sitio de Pages | Worker | Configuración | Función |
| --- | --- | --- | --- |
| `agendia-als` | `agendia-web-als` | `wrangler.agendia-web.jsonc` | Interfaz y panel protegido en `/admin/agendia` |
| `agendia-als` | `agendia-api` | `wrangler.agendia-api.jsonc` | API con Firebase `agendia-als`, D1 `agendia-data` y R2 `agendia-files` |
| `agendia-app` | `agendia-web` | `wrangler.jsonc` | Interfaz de transición conectada por Pages al servicio anterior |

Las dos interfaces usan `src/agendia-ui.ts` con instancias distintas del contenedor `AgendiaWeb`. Solo reciben los cuatro valores públicos de Firebase de su proyecto al compilar la imagen. El Worker independiente valida el origen configurado en `AGENDIA_PUBLIC_ORIGIN`. La configuración de transición mantiene su origen predeterminado. Los dos perfiles rechazan rutas de API antes de iniciar la interfaz.

El perfil independiente de Pages enlaza `AGENDIA_WEB` a `agendia-web-als` y `AGENDIA_API` a `agendia-api`. El gateway conserva el origen y el token de Firebase. Solo la API recibe secretos en tiempo de ejecución y valida permisos. Consulta los [requisitos para activar el perfil independiente](../docs/independencia.md).

La API usa `worker-oidc` para Firebase Admin. El binding [OIDC de Cloudflare](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/) fija la audiencia del proveedor de Google. Solo el contenedor privado de la API puede solicitar una credencial temporal mediante un POST vacío a `http://agendia-data.internal/identity`. No guardes credenciales de Google en la imagen ni en las variables del Worker.

Para probar los tres Workers desde la raíz del repositorio sin publicar ni migrar datos, ejecuta lo siguiente.

```sh
pnpm --filter agendia-cloudflare-host run check
```

`node scripts/deploy-agendia.mjs` sin argumentos valida exclusivamente la transición. Evita su opción `--deploy` al trabajar en la aplicación independiente. Las migraciones propias están en `migrations-agendia/`. Las tareas de recuperación y migraciones heredadas no se ejecutan desde este repositorio.
