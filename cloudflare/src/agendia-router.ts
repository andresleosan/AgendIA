import { INDEPENDENT_ORIGIN, isAgendiaAdminPage, isUiRequest, PUBLIC_ORIGIN, rejected, serviceResponse } from '../../pages-gateway/worker.mjs';

export async function handleUiRequest(request: Request, get: (name: string) => { fetch(request: Request): Promise<Response> }, publicOrigin: string = PUBLIC_ORIGIN): Promise<Response> {
  if (publicOrigin !== PUBLIC_ORIGIN && publicOrigin !== INDEPENDENT_ORIGIN) return rejected(request, 503);
  if (new URL(request.url).origin !== publicOrigin || (!isUiRequest(request)
    && !(publicOrigin === INDEPENDENT_ORIGIN && isAgendiaAdminPage(request)))) return rejected(request);
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== publicOrigin) return rejected(request, 403);
  return serviceResponse(request, get('agendia-ui'), publicOrigin);
}
