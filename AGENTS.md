# AgendIA repository guidelines

AgendIA owns its commercial appointment product, API, data, administration and planning. Read `DESIGN.md` before changing interfaces. Preserve Agenda clara, the approved AgendIA name and slogan, Sarin Bot as mascot and assistant, and ALS Development Studio credits.

## Ejecución y alcance

- En este proyecto `/avanzar` siempre corresponde a [la skill local](.agents/skills/avanzar/SKILL.md). No ejecutes una skill homónima de otro producto. La única fuente de progreso es [el registro de AgendIA](docs/implementation/agendia/tasks.json). Usa el selector y las transiciones de la [guía](docs/implementation/agendia/PLAN.md). El historial de Fresha sirve para consultar requisitos.
- Antes de elegir la siguiente tarea, ejecuta `node .agents/skills/avanzar/scripts/check-plan.mjs --next` desde esta raíz. Conserva el trabajo activo y los cambios locales. El plan no requiere otro checkout.
- Usa Node 24.22.1, pnpm 11.23.0, el lockfile existente y TypeScript estricto. Sigue el estilo local con dos espacios y punto y coma en código.
- La interfaz se ubica en `src/app`, `src/components`, `src/hooks` y `src/lib/client`. La API comercial vive en `src/app/api` y `src/lib/server`. El gateway público es `pages-gateway/worker.mjs`. Preserva Origin, el token de autorización y los límites de cada servicio.
- El perfil propio usa Pages `agendia-als`, interfaz `agendia-web-als`, API privada `agendia-api`, D1 `agendia-data`, R2 `agendia-files` y un proyecto Firebase exclusivo. Ver [independencia](docs/independencia.md). La configuración predeterminada solo mantiene la transición de producción. No mezcles perfiles, privilegios ni recursos.
- La imagen de UI excluye API, Hub e instrumentación. El único panel propio es `/admin/agendia`. La API no admite las rutas internas, configuración del Hub, emisores, webhooks ni operaciones de WhatsApp. Solo cuatro valores públicos de Firebase pueden entrar en la compilación del cliente. No guardes secretos, tokens ni exportaciones privadas en Git ni en imágenes.
- Inicia la infraestructura propia vacía de datos comerciales. No importes usuarios, UID, permisos ni datos de Sarin. Mantén desactivados WhatsApp de plataforma y los envíos reales hasta que se autoricen. Preserva los contactos de cada negocio y los datos previos del navegador.
- Para publicar, cambiar infraestructura, migrar, enviar o conceder privilegios aplica la autorización explícita de la sesión al alcance indicado. `node scripts/deploy-agendia.mjs` sin argumentos solo valida la publicación de transición. Nunca modifiques servicios de Sarin desde este repositorio.
- Verifica con `pnpm run typecheck`, `pnpm test`, `pnpm audit --audit-level=high`, `node --test pages-gateway/tests/*.test.mjs`, `pnpm --filter agendia-cloudflare-host run check`, `pnpm run build:pages` y las pruebas del plan. Para infraestructura comprueba también las imágenes Docker de UI y API sin credenciales reales.

## Cierre obligatorio: dónde continuar

Cierra en español incluso fuera de `/avanzar` con **«Continuar en: AgendIA — `E:/Proyectos/AgendIA`. Acción: seguir en este proyecto. Motivo: <siguiente trabajo concreto>.»** Consulta el selector vigente. Describe cualquier bloqueo de forma concreta. Solo si el siguiente objetivo pertenece expresamente a otro producto, indica su carpeta, el cambio de proyecto y un mensaje breve de continuidad sin duplicar estados.
