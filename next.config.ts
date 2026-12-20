import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone',
  serverExternalPackages: ['@kubernetes/client-node', 'postgres'],
  // niemand bettet Shipli ein: sonst könnte eine App unter derselben Hauptdomain Klicks auf Shipli umleiten
  headers: () => [{ source: '/:path*', headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'none'" }] }],
  turbopack: {
    rules: {
      '*.css': { loaders: ['@tailwindcss/turbopack'], as: '*.css' },
    },
  },
};

export default config;
