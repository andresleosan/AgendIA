import { expect, vi } from 'vitest';
import { withEmptyAgendiaTestStorage } from '../scripts/agendia-data-local.mjs';

export async function withAgendiaTransport(run: () => Promise<void>) {
  await withEmptyAgendiaTestStorage(async ({ initialize, serve }: {
    initialize(): Promise<void>;
    serve(request: Request): Promise<Response>;
  }) => {
    await initialize();
    // Exercise the HTTP error mapping and retry logic against an in-process Worker.
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('http://agendia-data.internal/execute');
      expect(init.method).toBe('POST');
      return serve(new Request(url, init));
    });
    vi.stubGlobal('fetch', transport);
    try {
      await run();
      expect(transport).toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
}
