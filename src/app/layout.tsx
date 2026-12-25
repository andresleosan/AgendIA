import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { AuthProvider } from "@/components/auth-provider";
import { OwnerConfigurationProvider } from "@/components/owner-configuration-provider";

const dmSans = localFont({ src: "../../public/fonts/dm-sans-latin.woff2", weight: "400 700", variable: "--font-dm-sans", display: "swap" });
const spaceGrotesk = localFont({ src: "../../public/fonts/space-grotesk-latin.woff2", weight: "400 700", variable: "--font-space-grotesk", display: "swap" });
const plexMono = localFont({ src: "../../public/fonts/ibm-plex-mono-latin.woff2", weight: "400", variable: "--font-plex-mono", display: "swap", preload: false });

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === "agendia-als" ? "https://agendia-als.pages.dev" : "https://agendia-app.pages.dev"),
  title: "AgendIA | Tus clientes agendan, la IA trabaja",
  description: "Agenda y reservas para tu negocio con AgendIA. Sarin Bot es su mascota y asistente. Desarrollado por ALS Dev Studio.",
  icons: {
    icon: [{ url: "/brand/agendia-icon.svg", type: "image/svg+xml" }, { url: "/brand/agendia-192.png", type: "image/png", sizes: "192x192" }],
    apple: { url: "/brand/agendia-192.png", type: "image/png" },
  },
  openGraph: {
    type: "website", locale: "es_CO", siteName: "AgendIA",
    title: "AgendIA | Tus clientes agendan, la IA trabaja",
    description: "Agenda y reservas para tu negocio. Sarin Bot es la mascota y el asistente de AgendIA. Desarrollado por ALS Dev Studio.",
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="es" data-scroll-behavior="smooth" className={`${dmSans.variable} ${spaceGrotesk.variable} ${plexMono.variable}`}>
      <body className="min-h-screen antialiased selection:bg-sarin-blue selection:text-white">
        <AuthProvider><OwnerConfigurationProvider>{children}</OwnerConfigurationProvider></AuthProvider>
      </body>
    </html>
  );
}
