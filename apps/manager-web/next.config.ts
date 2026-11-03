import type { NextConfig } from 'next';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const https = process.env.STAYOPS_HTTPS === 'true';

const config: NextConfig = {
  transpilePackages: ['@stayops/ui', '@stayops/domain', '@stayops/contracts'],
  // Same-origin proxy, so the session cookie is never exposed to another origin.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API_URL}/v1/:path*` }];
  },
  poweredByHeader: false,
  devIndicators: false,
  // The page policy with its nonce comes from src/proxy.ts. These apply to everything, including the API proxy.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
          ...(https ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }] : []),
        ],
      },
    ];
  },
};

export default config;
