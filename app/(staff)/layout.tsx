import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { fontVars } from '@/lib/fonts';
import '../globals.css';
import DemoBanner from '@/components/ui/DemoBanner';
import { demoPublic } from '@/lib/server/pages';

export const metadata: Metadata = {
  title: 'TekOrbit · Post-Purchase Loyalty Journey Orchestrator',
  description: 'Coordinates post-purchase service, offers and trade-in touchpoints into one consented, human-approved customer journey.',
  robots: { index: false, follow: false },
};

export const dynamic = 'force-dynamic';

export default function StaffLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`dark ${fontVars}`} suppressHydrationWarning>
      <body className="antialiased bg-[#FBF9F9] dark:bg-[#0A0C10] text-slate-900 dark:text-slate-100 selection:bg-blue-600/30">{demoPublic() ? <DemoBanner /> : null}{children}</body>
    </html>
  );
}
