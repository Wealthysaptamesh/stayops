import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import './globals.css';

const inter = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' });

export const metadata: Metadata = {
  title: { default: 'StayOps', template: '%s · StayOps' },
  description: 'One calm workspace for bookings, rooms, revenue and the daily close.',
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#174D40' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN" className={inter.variable}>
      <body style={{ fontFamily: 'var(--font-inter), var(--font-sans)' }}>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
