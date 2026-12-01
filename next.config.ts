import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";

/**
 * Security headers are applied to every response. CSP stays strict in
 * production; Next's dev overlay needs 'unsafe-eval' locally.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/** Setzt CSP und Referrer-Policy selbst (Leitfaden §11.2) — siehe src/server/setter/whatsapp/signup-page.ts. */
const SELF_POLICED_PATH = "/api/integrations/whatsapp/signup";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Tests and e2e specs are type-checked separately (pnpm typecheck).
  typedRoutes: false,
  poweredByHeader: false,
  serverExternalPackages: ["@prisma/adapter-pg", "pg"],
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          ...(isProd
            ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]
            : []),
        ],
      },
      {
        // Überall außer der Signup-Seite für WhatsApp: Die setzt eigene CSP (Nonce,
        // Facebook-SDK) und Referrer-Policy. Next verwirft Header eines Route-Handlers,
        // die hier schon gesetzt sind — darum ist der Pfad ausgenommen.
        source: `/:path((?!${SELF_POLICED_PATH.slice(1)}$).*)`,
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
