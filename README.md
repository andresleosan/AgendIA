# AgendIA

**Tus clientes agendan, la IA trabaja.** Agenda comercial independiente, con Sarin Bot como mascota y asistente virtual.

Aplicación: https://agendia-app.pages.dev · Código: https://github.com/andresleosan/AgendIA

Para distinguir el producto de los servicios que aún comparte, consulta el [plan de independencia](docs/independencia.md).

## Aplicación y datos

AgendIA tiene su propio [plan de tareas](docs/implementation/agendia/PLAN.md), API privada, [esquema D1 y R2](docs/agendia-datos.md) y administración en `/admin/agendia`. El proyecto se puede desarrollar y validar sin instalar Sarin Bot. El asistente se ejecuta con los negocios, permisos y cuotas de AgendIA.

La configuración de producción sigue en transición. El perfil independiente está en `wrangler.agendia.jsonc` y `cloudflare/wrangler.agendia-api.jsonc`. Se verificó el acceso del titular con Google en el proyecto Firebase propio y el rol de administrador en una prueba local. La publicación requiere preparar sus secretos y el origen web definitivo. No se importaron usuarios ni datos. WhatsApp se habilitará solo cuando se disponga de una línea propia.

La UI se compila sin API, secretos ni instrumentación. Su Worker carece de red saliente. El contenedor de API admite solo las rutas comerciales y administrativas del producto mediante el gateway. Las credenciales privadas pertenecen al Worker de API.

## Desarrollo y validación

Usa Node 24.22.1 y pnpm 11.23.0, con el lockfile existente:

```sh
pnpm install --frozen-lockfile
pnpm run dev
pnpm run typecheck
pnpm run data:check
node --test .agents/skills/avanzar/scripts/*.test.mjs
pnpm audit --audit-level=high
pnpm test
node --test pages-gateway/tests/*.test.mjs
pnpm --filter agendia-cloudflare-host run check
pnpm run build
pnpm run build:pages
node scripts/deploy-agendia.mjs
docker build -t agendia-ui:check .
node scripts/smoke-agendia-image.mjs ui agendia-ui:check
docker build -t agendia-api:check -f Dockerfile.api .
node scripts/smoke-agendia-image.mjs api agendia-api:check
```

El servidor de desarrollo de UI bloquea las rutas API. Para probar la API y las operaciones de datos usa las pruebas de AgendIA con Miniflare local, identidades sintéticas y contenedores sin red. Sigue las instrucciones de independencia antes de usar servicios remotos.

`DESIGN.md` conserva Agenda clara, la marca AgendIA, el slogan y el crédito a Sarin Bot. Cambiar la marca no cambia contratos, identificadores de datos ni permisos.

## Despliegue de transición

Cada push a `main` de `andresleosan/AgendIA` ejecuta las comprobaciones de GitHub Actions. Si pasan y `AGENDIA_DEPLOY_ENABLED=true`, el workflow puede publicar la interfaz de transición en https://agendia-app.pages.dev. La auditoría de dependencias bloquea la publicación si detecta avisos altos o críticos. El workflow también verifica tipos, pruebas, límites del gateway, simulaciones del Worker, compilaciones y una imagen de UI sin API. Los pull requests solo ejecutan las comprobaciones.

Para **sincronizar sin desplegar**, incluye `[skip deploy]` en el mensaje del último commit que envíes a `main`. El trabajo `quality` se ejecuta completo y `deploy` se omite para ese SHA, incluso en reintentos y ejecuciones manuales de `workflow_dispatch`. Cada push posterior se evalúa por su último commit. Si envías una corrección que tampoco debe publicarse, vuelve a incluir la marca. La variable `AGENDIA_DEPLOY_ENABLED=false` permite suspender todas las publicaciones del workflow. No copies ni ejecutes el workflow de Sarin Hub desde aquí.

GitHub Actions utiliza el secreto dedicado `CLOUDFLARE_API_TOKEN`, la variable `CLOUDFLARE_ACCOUNT_ID` y las cuatro variables públicas `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID` del proyecto existente `sarinbotsaas`. El token de cuenta tiene `Individual Workers Editor` limitado a `agendia-web`, y `Workers Containers Write` y `Pages Write` en la cuenta de Cloudflare. Estos dos últimos permisos son de cuenta; el script restringe los destinos que despliega. No guardes el OAuth temporal del CLI como secreto de Actions. El despliegue local puede usar la sesión existente de Wrangler y esas mismas variables públicas. Las credenciales Admin, de proveedores o de WhatsApp nunca pertenecen a la imagen de UI ni a Git.

Pages `agendia-app` existe y `agendia-app.pages.dev` está autorizado en Firebase. La API central acepta su origen y genera sus enlaces de reserva. Mantener los webhooks, el issuer WIF y los enlaces históricos de Hub en su dominio actual. No configurar un segundo autodeploy de Pages o Workers que compita con Actions.

Para crear exactamente el proyecto Pages desde este directorio, usa `node cloudflare/node_modules/wrangler/bin/wrangler.js pages project create agendia-app --production-branch main --force`. En la versión fijada de Wrangler, ese flag evita que una sesión de agente convierta la creación de Pages en un despliegue de Workers. Los despliegues posteriores usan el proyecto existente y el gateway avanzado `_worker.js`, sin ese flag.

`node scripts/deploy-agendia.mjs` solo valida los destinos y muestra el alcance. Con `--deploy` exige un `main` limpio y publicado, exporta ese commit con `git archive` para construir el Worker y la imagen desde una copia fija, etiqueta la imagen con su SHA y vuelve a comprobar el estado de Git antes de cada publicación. Usa el export de Pages revisado y verifica que su gateway coincida exactamente con el commit. Publica exclusivamente `agendia-web` y Pages `agendia-app`. Antes de declarar éxito, comprueba las fronteras HTTP y espera que Worker, Pages e instancia activa del contenedor correspondan a la revisión publicada, sin errores ni rollout pendiente. No modifica D1/R2, secretos, flags, proveedores ni el Worker central. Estas comprobaciones no sustituyen la aceptación autenticada de los recorridos.

Una publicación puede quedar parcial entre Worker/Container y Pages. Ante un fallo, revisar el estado real de AgendIA antes de reintentar; el script no revierte automáticamente recursos. Mantener disponibles el commit y artefactos anteriores.

## Continuar las tareas

En la raíz de AgendIA ejecuta `/avanzar`. La [skill local](.agents/skills/avanzar/SKILL.md) usa un registro de progreso exclusivo de AgendIA. Para consultar sin iniciar una tarea usa `node .agents/skills/avanzar/scripts/check-plan.mjs --next`. La [conciliación de citas](docs/implementation/agendia/conciliacion.md) conserva las referencias históricas de funcionalidades pendientes.
