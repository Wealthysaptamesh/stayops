import type { Metadata, Viewport } from 'next';
import { Inter, Newsreader } from 'next/font/google';
import Link from 'next/link';
import type { CSSProperties, ReactNode } from 'react';
import { ConsentBanner } from '@/components/consent';
import { SiteBaseProvider } from '@/components/site-context';
import { getSite, siteBase } from '@/lib/server';
import { sitePath } from '@/lib/site-route';
import './globals.css';

const inter = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' });
const serif = Newsreader({ subsets: ['latin'], display: 'swap', variable: '--font-serif' });

export async function generateMetadata(): Promise<Metadata> {
  const { data, status } = await getSite();
  if (!data) return { title: status === 404 ? 'Hotel not found' : 'Temporarily unavailable' };
  return { title: { default: data.content.heading ?? data.hotel.name, template: `%s · ${data.hotel.name}` }, description: data.content.tagline ?? '', robots: { index: false } };
}

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  const { data, status } = await getSite();
  const base = await siteBase();
  const brand = data?.content.primaryColor ?? '#174D40';
  return (
    <html lang="en-IN" className={`${inter.variable} ${serif.variable}`} data-site-base={base}>
      <body style={{ fontFamily: 'var(--font-inter), var(--font-sans)', '--color-primary': brand, '--color-primary-hover': brand } as CSSProperties}>
        {data ? (
          <SiteBaseProvider base={base}>
            {/* Only a simulated site is a demonstration. A real hotel's site must never say it is one. */}
            {data.paymentsSimulated && <p className="bg-brass-tint px-4 py-1.5 text-center text-xs font-medium text-brass-ink">Demonstration site. Synthetic hotel, simulated payments. No stay will be provided and no real money moves.</p>}
            <header className="border-b border-line bg-surface">
              <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-4">
                <Link href={sitePath(base, '/')} className="serif text-xl font-medium text-primary">{data.content.heading ?? data.hotel.name}</Link>
                {data.content.phone && <a href={`tel:${data.content.phone.replace(/\s/g, '')}`} className="hidden text-sm text-muted hover:text-ink sm:block">{data.content.phone}</a>}
              </div>
            </header>
            {children}
            <footer className="mt-12 border-t border-line bg-surface">
              <div className="mx-auto flex max-w-5xl flex-col gap-1 px-4 py-6 text-xs text-muted">
                <p className="font-medium text-ink">{data.hotel.name}</p>
                <p>{data.content.address ?? data.hotel.address}</p>
                <p>Check-in from {data.hotel.checkInTime.slice(0, 5)}. Check-out by {data.hotel.checkOutTime.slice(0, 5)}.</p>
              </div>
            </footer>
            <ConsentBanner />
          </SiteBaseProvider>
        ) : (
          <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-2 px-4 text-center">
            <h1 className="serif text-2xl">{status === 404 ? 'This hotel site was not found' : 'This site is temporarily unavailable'}</h1>
            <p className="text-sm text-muted">{status === 404 ? 'Check the address and try again.' : 'Please try again in a few minutes.'}</p>
          </main>
        )}
      </body>
    </html>
  );
}
