import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { fontVars } from '@/lib/fonts';
import '../globals.css';
import DemoBanner from '@/components/ui/DemoBanner';
import { demoPublic } from '@/lib/server/pages';

export const metadata: Metadata = { title: 'Reply to your dealer', robots: { index: false, follow: false } };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#0A0C10' };

export default function ReplyLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`dark ${fontVars}`}>
      <body className="antialiased bg-[#FBF9F9] dark:bg-[#0A0C10] text-slate-900 dark:text-slate-100 selection:bg-blue-600/30">{demoPublic() ? <DemoBanner /> : null}{children}</body>
    </html>
  );
}
