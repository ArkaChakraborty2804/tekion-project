import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { fontVars } from '@/lib/fonts';
import '../globals.css';
import DemoBanner from '@/components/ui/DemoBanner';
import { demoPublic } from '@/lib/server/pages';

export const metadata: Metadata = { title: 'Reply to your dealer', robots: { index: false, follow: false } };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#FFFFFF' };

export default function ReplyLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={fontVars}>
      <body className="antialiased bg-[#F4F7F7] text-slate-900 selection:bg-[#00C3B4]/30">{demoPublic() ? <DemoBanner /> : null}{children}</body>
    </html>
  );
}
