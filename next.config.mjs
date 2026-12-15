/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["postgres", "@electric-sql/pglite", "bcryptjs", "exceljs"],
  // Embedded demo database (DEMO_EMBEDDED_DB=true): PGlite reads its .wasm/.data files from
  // its own dist folder and the migrator reads ./drizzle at runtime; neither is visible to
  // static file tracing, so ship them with every server function.
  // "instrumentation" covers src/instrumentation.ts, which warms the database up at start.
  outputFileTracingIncludes: {
    "/*": ["./node_modules/@electric-sql/pglite/dist/*.{wasm,data}", "./drizzle/**/*"],
    instrumentation: ["./node_modules/@electric-sql/pglite/dist/*.{wasm,data}", "./drizzle/**/*"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
