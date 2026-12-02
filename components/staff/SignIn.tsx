'use client';
/**
 * Staff sign-in. In the demo, staff pick a persona (seeded identities, loopback/dev only). In production this screen is
 * replaced by the dealer group's single sign-on (OIDC); the API already verifies OIDC tokens (docs/SECURITY.md).
 */
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { cx, Logo } from '../ui/kit';

const ROLE_INFO: Record<string, { title: string; does: string }> = {
  group_admin: { title: 'Dealer group admin', does: 'Everything, plus rules publishing and demo controls' },
  rooftop_manager: { title: 'Service manager', does: 'Approvals, cases and journey rules for one dealership' },
  service_advisor: { title: 'Service advisor', does: 'Approves messages, works safety cases, sees bookings' },
  approver: { title: 'Approver', does: 'Reviews and approves drafted messages' },
  analyst: { title: 'Analyst', does: 'Dashboards only: names and message text are masked' },
  support: { title: 'Support', does: 'Read-only, with the audit log' },
};

export default function SignIn({ users, offline, devOff, onSignIn }: {
  users: Array<{ sub: string; name: string; role: string }> | null; offline: boolean; devOff: boolean; onSignIn: (sub: string) => void;
}) {
  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-[#0A0C10] text-[#FFFBF7]">
      <div className="w-full max-w-3xl">
        <div className="flex items-center gap-3 mb-8">
          <Logo size={40} />
          <div>
            <p className="text-lg font-bold font-display leading-tight">TekOrbit</p>
            <p className="text-xs text-[#E0DBD7]">Post-purchase loyalty journey orchestrator</p>
          </div>
        </div>
        <h1 className="text-3xl font-bold font-display tracking-tight">Sign in</h1>
        <p className="mt-2 text-sm text-[#AFAFAF] max-w-xl">
          Choose a role to explore the console. Each role sees exactly what it is allowed to: analysts never see customer names or message text.
        </p>

        {offline ? <p role="alert" className="mt-6 text-sm text-rose-400">The server is not reachable.</p>
          : devOff ? <p role="alert" className="mt-6 text-sm text-amber-300">Demo sign-in is off on this server. Staff sign in with the dealer group&apos;s single sign-on.</p>
          : !users ? <p className="mt-6 text-sm text-[#AFAFAF]">Loading…</p>
          : (
            <ul className="mt-8 grid gap-3 sm:grid-cols-2">
              {users.map((u) => {
                const info = ROLE_INFO[u.role] ?? { title: u.role, does: '' };
                const featured = u.role === 'service_advisor' || u.role === 'group_admin';
                return (
                  <li key={u.sub}>
                    <button type="button" onClick={() => onSignIn(u.sub)}
                      className={cx('group w-full text-left rounded-xl border p-4 transition-colors cursor-pointer',
                        featured ? 'border-[#00C3B4]/50 bg-[#14181F] hover:border-[#00C3B4]' : 'border-white/10 bg-[#14181F] hover:border-white/30')}>
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-semibold">{info.title}</p>
                          <p className="text-xs text-[#AFAFAF] mt-0.5">{u.name}</p>
                        </div>
                        <ArrowRight className="w-4 h-4 text-[#00C3B4] opacity-60 group-hover:opacity-100 group-hover:translate-x-0.5 transition" aria-hidden="true" />
                      </div>
                      <p className="mt-2 text-xs text-[#E0DBD7]">{info.does}</p>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

        <p className="mt-8 flex items-center gap-2 text-xs text-[#AFAFAF]">
          <ShieldCheck className="w-4 h-4 text-[#00C3B4]" aria-hidden="true" />
          Demo sign-in with synthetic data. In production, staff sign in through the dealer group&apos;s identity provider.
        </p>
      </div>
    </div>
  );
}
