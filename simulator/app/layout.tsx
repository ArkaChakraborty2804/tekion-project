import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Inter, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-mono-face', display: 'swap' });

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'DMS Simulator · stands in for Tekion APC',
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${mono.variable}`}>
      <body className="antialiased min-h-screen">
        {process.env.DEMO_PUBLIC === '1' ? (
          <div role="note" className="w-full bg-[#00C3B4] text-[#0A0C10] text-[11px] font-semibold text-center px-3 py-1.5">
            Public demo · synthetic data only · no login · stands in for the dealer DMS
          </div>
        ) : null}
        {children}
      </body>
    </html>
  );
}
