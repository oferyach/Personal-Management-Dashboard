import type { NextConfig } from "next";

/**
 * Security headers are installed from Phase 0 so they can never be forgotten.
 * Content-Security-Policy is NOT set here: a CSP nonce must be generated per
 * request, which only middleware can do (see src/middleware.ts). Next.js then
 * attaches that nonce to its own inline scripts.
 */

/**
 * Server Actions reject a body over 1 MB by default. The asset console uploads
 * through a Server Action, and the store admits files up to 25 MiB
 * (`MAX_ASSET_BYTES` in `src/lib/assetMedia.ts`), so the default cuts off most real
 * photos before the action ever runs.
 *
 * Written as a number rather than a string: the config's size suffixes are decimal
 * (`mb` = 10^6), so `"26mb"` is 26,000,000 bytes and would still reject a file at
 * the 26,214,400-byte ceiling. The extra 32 KiB is room for the boundaries, part
 * headers and field metadata that `multipart/form-data` adds around the bytes.
 *
 * This limit is global to Server Actions, not per action, so every mutation in the
 * app now accepts a larger body. That is acceptable here because actions are
 * session-authenticated and still origin-checked, but it is a real loosening: the
 * upload route handler keeps its own streaming, size-checked write path.
 */
const SERVER_ACTION_BODY_LIMIT_BYTES = 25 * 1024 * 1024 + 32 * 1024;

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  // Local development is commonly opened through the loopback address rather
  // than `localhost`; allow that hostname to load dev assets and Server Actions.
  allowedDevOrigins: ["127.0.0.1"],
  experimental: {
    serverActions: {
      bodySizeLimit: SERVER_ACTION_BODY_LIMIT_BYTES,
    },
  },
  // Native addon: must not be bundled by SWC/Turbopack.
  serverExternalPackages: ["better-sqlite3"],
  // Migration SQL must exist inside the standalone image so upgrades can run.
  outputFileTracingIncludes: {
    "/**": ["./drizzle/**/*"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-DNS-Prefetch-Control", value: "off" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), browsing-topics=(), interest-cohort=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
