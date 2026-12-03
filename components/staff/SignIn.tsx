'use client';
/**
 * Demo landing: two doors. "I'm the dealer" opens the staff console as the dealership team; "I'm a customer" picks a
 * car owner and opens their Digital Garage. (Roles such as analyst still exist in the API; the demo keeps them out of
 * the way.) In production the dealer door is the dealer group's single sign-on and customers arrive from their email.
 */
import { ArrowRight, Building2, Car, LogOut, Search, ShieldCheck, Smartphone } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cx, Logo, VehicleImage } from '../ui/kit';

const DEALER_IDENTITY = 'dev-admin';

export interface ProfileCar { ownershipId: string; vin: string; year: number; make: string; model: string; rooftop: string; since: string }
export interface Session {
  googleClientId: string | null;
  account: { name: string; email: string } | null;
  cars: ProfileCar[];
  settingUp: boolean;
}
/** Identity value the console uses once the dealer door is opened with a Google session (the cookie carries the auth). */
export const SESSION_IDENTITY = 'session';

interface Owner { customer_id: string; full_name: string; year: number; make: string; model: string; rooftop: string; party_id: string }

export default function SignIn({ users, offline, devOff, onSignIn, session, onSession }: {
  users: Array<{ sub: string; name: string; role: string }> | null; offline: boolean; devOff: boolean; onSignIn: (sub: string) => void;
  session: Session | null; onSession: (s: Session) => void;
}) {
  const [door, setDoor] = useState<'choose' | 'customer'>('choose');
  const google = !!session?.googleClientId;
  const signedIn = !!session?.account;
  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-[#0A0C10] text-[#FFFBF7]">
      <div className="w-full max-w-4xl">
        <div className="flex items-center gap-3 mb-10">
          <Logo size={40} />
          <div>
            <p className="text-lg font-bold font-display leading-tight">TekOrbit</p>
            <p className="text-xs text-[#E0DBD7]">Post-purchase loyalty journey orchestrator</p>
          </div>
        </div>

        {offline ? <p role="alert" className="text-sm text-rose-400">The server is not reachable.</p>
          : google && !signedIn ? <GoogleSignIn clientId={session!.googleClientId!} onSession={onSession} />
          : devOff && !google ? <p role="alert" className="text-sm text-amber-300">Demo entry is off on this server. Staff sign in with the dealer group&apos;s single sign-on.</p>
          : door === 'choose' ? (
            <>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h1 className="text-3xl sm:text-4xl font-bold font-display tracking-tight">{signedIn ? `Hi ${session!.account!.name.split(' ')[0]}, who are you today?` : 'Who are you today?'}</h1>
                  <p className="mt-2 text-sm text-[#AFAFAF]">See the same journey from both sides.</p>
                </div>
                {signedIn ? <SignOutButton email={session!.account!.email} onSession={onSession} clientId={session!.googleClientId!} /> : null}
              </div>
              <div className="mt-8 grid gap-4 md:grid-cols-2">
                <button type="button" disabled={!signedIn && !users} onClick={() => onSignIn(signedIn ? SESSION_IDENTITY : users?.some((u) => u.sub === DEALER_IDENTITY) ? DEALER_IDENTITY : users?.[0]?.sub ?? '')}
                  className="group text-left rounded-2xl border border-white/10 bg-[#14181F] hover:border-[#00C3B4] p-6 transition-colors cursor-pointer disabled:opacity-50">
                  <span className="w-12 h-12 rounded-xl bg-[#1D232F] flex items-center justify-center"><Building2 className="w-6 h-6 text-[#00C3B4]" /></span>
                  <p className="mt-5 text-xl font-semibold">I&apos;m the dealer</p>
                  <p className="mt-1.5 text-sm text-[#AFAFAF]">Approve messages, handle safety cases, see bookings and how the AI is doing.</p>
                  <span className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-[#00C3B4]">Open dealer console <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition" /></span>
                </button>
                <button type="button" onClick={() => setDoor('customer')}
                  className="group text-left rounded-2xl border border-white/10 bg-[#FFFBF7] text-[#222630] hover:border-[#00C3B4] p-6 transition-colors cursor-pointer">
                  <span className="w-12 h-12 rounded-xl bg-[#E6FAF8] flex items-center justify-center"><Smartphone className="w-6 h-6 text-[#00897F]" /></span>
                  <p className="mt-5 text-xl font-semibold">I&apos;m a customer</p>
                  <p className="mt-1.5 text-sm text-[#4D4D4D]">Open my Digital Garage: messages from my dealer, book a service, ask about my car.</p>
                  <span className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-[#00897F]">{signedIn ? 'My cars' : 'Choose my car'} <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition" /></span>
                </button>
              </div>
            </>
          ) : signedIn ? <MyCars session={session!} onSession={onSession} onBack={() => setDoor('choose')} />
            : <CustomerDoor onBack={() => setDoor('choose')} />}

        <p className="mt-10 flex items-center gap-2 text-xs text-[#AFAFAF]">
          <ShieldCheck className="w-4 h-4 text-[#00C3B4]" aria-hidden="true" />
          {google ? 'Demo: anyone signed in can open the dealer console. Dealer data is synthetic; your own cars are demo cars created for you.'
            : <>Demo with synthetic data. In production, staff use single sign-on and customers open their Garage from their dealer&apos;s email.</>}
        </p>
      </div>
    </div>
  );
}

function CustomerDoor({ onBack }: { onBack: () => void }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<Owner[] | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const t = setTimeout(() => {
      fetch(`/api/dev/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((r) => (r.ok ? r.json() : { items: [] })).then((d) => setItems(d.items)).catch(() => setItems([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);
  const open = async (o: Owner) => {
    setOpening(o.customer_id);
    setError('');
    const res = await fetch(`/api/dev/customers/${o.customer_id}/garage`, { method: 'POST' }).catch(() => null);
    const d = await res?.json().catch(() => null);
    if (res?.ok && d?.garageUrl) { window.location.href = d.garageUrl; return; }
    setError(d?.error ?? 'Could not open this Garage.');
    setOpening(null);
  };
  return (
    <div>
      <button type="button" onClick={onBack} className="text-xs text-[#AFAFAF] hover:text-white cursor-pointer">← Back</button>
      <h1 className="mt-3 text-3xl font-bold font-display tracking-tight">Which car is yours?</h1>
      <p className="mt-2 text-sm text-[#AFAFAF]">Pick an owner to see their Digital Garage. Customers you create in the DMS Simulator appear first.</p>
      <div className="mt-6 relative max-w-md">
        <Search className="w-4 h-4 text-[#AFAFAF] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a name or a car (Camry, Shreya…)" aria-label="Search owners"
          className="w-full h-11 pl-9 pr-3 rounded-xl border border-white/10 bg-[#14181F] text-sm text-white placeholder:text-[#777] focus:outline-none focus:border-[#00C3B4]" />
      </div>
      {error ? <p role="alert" className="mt-3 text-sm text-rose-400">{error}</p> : null}
      {items === null ? <p className="mt-6 text-sm text-[#AFAFAF]">Loading…</p> : !items.length ? <p className="mt-6 text-sm text-[#AFAFAF]">No owners found.</p> : (
        <ul className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((o) => (
            <li key={o.customer_id}>
              <button type="button" onClick={() => void open(o)} disabled={!!opening}
                className={cx('w-full text-left rounded-xl overflow-hidden border bg-[#14181F] transition-colors cursor-pointer disabled:cursor-wait',
                  opening === o.customer_id ? 'border-[#00C3B4]' : 'border-white/10 hover:border-white/30')}>
                <div className="relative h-24 bg-[#1D232F]"><VehicleImage make={o.make} model={o.model} year={o.year} className="w-full h-full object-cover" /></div>
                <div className="p-3">
                  <p className="text-sm font-semibold">{o.full_name}</p>
                  <p className="text-xs text-[#AFAFAF] flex items-center gap-1.5"><Car className="w-3.5 h-3.5" />{o.year} {o.make} {o.model}</p>
                  <p className="mt-0.5 text-[11px] text-[#777]">{o.rooftop}{o.party_id.startsWith('DMS-') ? ' · from simulator' : ''}</p>
                  {opening === o.customer_id ? <p className="mt-1 text-[11px] text-[#00C3B4]">Opening Garage…</p> : null}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------- Sign in with Google ---------- */

interface Gsi {
  accounts: { id: {
    initialize(o: { client_id: string; callback: (r: { credential: string }) => void; ux_mode?: string; auto_select?: boolean }): void;
    renderButton(el: HTMLElement, o: Record<string, unknown>): void;
    disableAutoSelect(): void;
  } };
}
let gsiLoad: Promise<Gsi> | null = null;
function loadGsi(): Promise<Gsi> {
  gsiLoad ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve((window as unknown as { google: Gsi }).google);
    s.onerror = () => { gsiLoad = null; reject(new Error('Could not load Google sign-in.')); };
    document.head.appendChild(s);
  });
  return gsiLoad;
}

function GoogleSignIn({ clientId, onSession }: { clientId: string; onSession: (s: Session) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    loadGsi().then((g) => {
      if (!live || !box.current) return;
      g.accounts.id.initialize({
        client_id: clientId, ux_mode: 'popup',
        callback: async ({ credential }) => {
          setBusy(true); setError('');
          const res = await fetch('/api/auth/google', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ credential }) }).catch(() => null);
          const d = await res?.json().catch(() => null);
          setBusy(false);
          if (res?.ok && d) onSession({ googleClientId: clientId, ...d });
          else setError(d?.error ?? 'Sign-in failed. Please try again.');
        },
      });
      g.accounts.id.renderButton(box.current, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signin_with', width: 280 });
    }).catch((e: Error) => setError(e.message));
    return () => { live = false; };
  }, [clientId, onSession]);
  return (
    <div className="max-w-xl">
      <h1 className="text-3xl sm:text-4xl font-bold font-display tracking-tight">Your car, looked after.</h1>
      <p className="mt-3 text-sm text-[#AFAFAF]">Sign in to see your cars, get reminders from your dealer, book a service and ask about your car. You can also open the dealer console to see the other side.</p>
      <div className="mt-8 min-h-[44px]" ref={box} aria-label="Sign in with Google" />
      {busy ? <p className="mt-3 text-sm text-[#00C3B4]">Signing you in…</p> : null}
      {error ? <p role="alert" className="mt-3 text-sm text-rose-400">{error}</p> : null}
      <p className="mt-6 text-xs text-[#777]">We use your Google name and email only to find your cars and to email you about them.</p>
    </div>
  );
}

function SignOutButton({ email, onSession, clientId }: { email: string; onSession: (s: Session) => void; clientId: string }) {
  const out = async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => null);
    localStorage.removeItem('identity');
    void loadGsi().then((g) => g.accounts.id.disableAutoSelect()).catch(() => undefined);
    onSession({ googleClientId: clientId, account: null, cars: [], settingUp: false });
  };
  return (
    <button type="button" onClick={() => void out()} className="inline-flex items-center gap-1.5 text-xs text-[#AFAFAF] hover:text-white cursor-pointer">
      <span className="hidden sm:inline">{email}</span><LogOut className="w-3.5 h-3.5" /> Sign out
    </button>
  );
}

/** The signed-in person's cars. New accounts wait a few seconds while the DMS Simulator sells them two demo cars. */
function MyCars({ session, onSession, onBack }: { session: Session; onSession: (s: Session) => void; onBack: () => void }) {
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!session.settingUp) return;
    const t = setInterval(async () => {
      const d = await fetch('/api/auth/session').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (d && (d.cars.length || !d.settingUp)) onSession(d);
    }, 4000);
    return () => clearInterval(t);
  }, [session.settingUp, onSession]);
  const open = async (c: ProfileCar) => {
    setOpening(c.ownershipId); setError('');
    const res = await fetch(`/api/me/cars/${encodeURIComponent(c.ownershipId)}/garage`, { method: 'POST' }).catch(() => null);
    const d = await res?.json().catch(() => null);
    if (res?.ok && d?.garageUrl) { window.location.href = d.garageUrl; return; }
    setError(d?.error ?? 'Could not open this Garage.');
    setOpening(null);
  };
  return (
    <div>
      <button type="button" onClick={onBack} className="text-xs text-[#AFAFAF] hover:text-white cursor-pointer">← Back</button>
      <h1 className="mt-3 text-3xl font-bold font-display tracking-tight">My cars</h1>
      <p className="mt-2 text-sm text-[#AFAFAF]">{session.account?.name} · {session.account?.email}</p>
      {error ? <p role="alert" className="mt-3 text-sm text-rose-400">{error}</p> : null}
      {!session.cars.length ? (
        <p className="mt-8 text-sm text-[#AFAFAF]">{session.settingUp
          ? 'Your dealer is adding your two demo cars from the DMS. This takes a few seconds (up to a minute if the DMS Simulator is waking up)…'
          : 'No cars found for this email yet. Cars sold to this email in the DMS Simulator appear here.'}</p>
      ) : (
        <ul className="mt-6 grid gap-4 sm:grid-cols-2">
          {session.cars.map((c) => (
            <li key={c.ownershipId}>
              <button type="button" onClick={() => void open(c)} disabled={!!opening}
                className={cx('w-full text-left rounded-2xl overflow-hidden border bg-[#14181F] transition-colors cursor-pointer disabled:cursor-wait',
                  opening === c.ownershipId ? 'border-[#00C3B4]' : 'border-white/10 hover:border-white/30')}>
                <div className="relative h-44 bg-[#1D232F]"><VehicleImage make={c.make} model={c.model} year={c.year} showCredit className="w-full h-full object-cover" /></div>
                <div className="p-4">
                  <p className="text-lg font-semibold">{c.year} {c.make} {c.model}</p>
                  <p className="text-xs text-[#AFAFAF]">{c.rooftop} · owned since {c.since.slice(0, 10)}</p>
                  <p className="mt-2 inline-flex items-center gap-1.5 text-sm font-semibold text-[#00C3B4]">{opening === c.ownershipId ? 'Opening Garage…' : 'Open my Digital Garage'} <ArrowRight className="w-4 h-4" /></p>
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
