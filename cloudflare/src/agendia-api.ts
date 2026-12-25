import { Container, ContainerProxy } from '@cloudflare/containers';
import { apiEnvironment, apiName, handleAgendiaData, handleApiRequest, type ApiEnvironment } from './agendia-runtime.ts';

export { ContainerProxy };

interface Bindings extends ApiEnvironment {
  AGENDIA_API_CONTAINER: DurableObjectNamespace<AgendiaApi>;
}

// The SDK types static outbound handlers through the global Worker environment.
declare global {
  namespace Cloudflare { interface Env extends Bindings {} }
}

export class AgendiaApi extends Container<Bindings> {
  override defaultPort = 3000;
  override sleepAfter = '2m';
  override enableInternet = true;
  override interceptHttps = false;

  constructor(ctx: ConstructorParameters<typeof Container<Bindings>>[0], env: Bindings) {
    super(ctx, env);
    this.envVars = apiEnvironment(env);
  }

  override onError(_error: unknown): void {
    throw new Error('API de AgendIA temporalmente no disponible.');
  }
}

AgendiaApi.outboundByHost = { 'agendia-data.internal': handleAgendiaData };

export default {
  fetch(request: Request, env: Bindings) {
    return handleApiRequest(request, env, () => env.AGENDIA_API_CONTAINER.get(env.AGENDIA_API_CONTAINER.idFromName(apiName)));
  },
} satisfies ExportedHandler<Bindings>;
