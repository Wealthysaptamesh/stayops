import type { NextConfig } from 'next';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

const config: NextConfig = {
  transpilePackages: ['@stayops/ui', '@stayops/domain', '@stayops/contracts'],
  // Same-origin proxy, so the session cookie is never exposed to another origin.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API_URL}/v1/:path*` }];
  },
  poweredByHeader: false,
  devIndicators: false,
};

export default config;
