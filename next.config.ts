import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone',
  serverExternalPackages: ['@kubernetes/client-node', 'postgres'],
  // niemand bettet Shipli ein: sonst könnte eine App unter derselben Hauptdomain Klicks auf Shipli umleiten
  headers: () => [
    { source: '/:path*', headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'none'" }] },
    // ein Jahr nur HTTPS, auch beim ersten Aufruf ohne https:// davor. Ohne includeSubDomains: was sonst noch unter der
    // Domain läuft, gehört nicht Shipli; /api/google antwortet auf den Domains der User (src/domains.ts)
    { source: '/((?!api/google/).*)', headers: [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }] },
  ],
  turbopack: {
    rules: {
      '*.css': { loaders: ['@tailwindcss/turbopack'], as: '*.css' },
    },
  },
};

export default config;
