import type { NextConfig } from 'next';

const config: NextConfig = {
  transpilePackages: ['@stayops/ui', '@stayops/domain', '@stayops/contracts'],
  poweredByHeader: false,
  devIndicators: false,
  // One hostname per hotel in development (saffron.localhost:3001, neem.localhost:3001).
  allowedDevOrigins: ['saffron.localhost', 'neem.localhost'],
};

export default config;
