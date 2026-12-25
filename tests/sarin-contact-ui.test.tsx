import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MarketingHome } from '@/components/marketing-home';
import HelpPage from '@/app/ayuda/page';
import manifest from '@/app/manifest';

vi.mock('@/components/platform-whatsapp-link', () => ({ PlatformWhatsAppLink: () => null }));

describe('AgendIA identity and support', () => {
  it.each([
    [false, undefined, '/soporte'],
    [true, 'https://agendia-app.pages.dev', 'https://agendia-app.pages.dev/soporte'],
    [true, undefined, 'mailto:alsdevstudio@alsdevstudio.com'],
  ] as const)('uses AgendIA support on the homepage (standalone=%s, origin=%s)', (standalone, publicAppUrl, href) => {
    const html = renderToStaticMarkup(createElement(MarketingHome, { standalone, publicAppUrl }));
    expect(html).toContain('href="' + href + '"');
    expect(html).toContain('Soporte de AgendIA');
    expect(html).toContain('mascota de AgendIA');
    expect(html).not.toMatch(/wa\.me|sarinbotsaas\.pages\.dev/);
  });

  it('keeps the business channels separate from the public support contact', () => {
    const html = renderToStaticMarkup(createElement(HelpPage));
    expect(html).toContain('href="/soporte"');
    expect(html).toContain('Soporte privado de AgendIA');
    expect(html).toContain('href="mailto:alsdevstudio@alsdevstudio.com"');
    expect(html).not.toContain('wa.me/');
  });

  it('identifies the installed app and its mascot separately', () => {
    expect(manifest().name).toBe('AgendIA');
    expect(manifest().description).toContain('Sarin Bot');
    expect(manifest().description).toContain('mascota');
  });
});
