'use client';
/**
 * Demo landing: two doors. "I'm the dealer" opens the staff console as the dealership team; "I'm a customer" picks a
 * car owner and opens their Digital Garage. (Roles such as analyst still exist in the API; the demo keeps them out of
 * the way.) In production the dealer door is the dealer group's single sign-on and customers arrive from their email.
 */
import { ArrowRight, Building2, Car, Search, ShieldCheck, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cx, Logo, VehicleImage } from '../ui/kit';

const DEALER_IDENTITY = 'dev-admin';

interface Owner { customer_id: string; full_name: string; year: number; make: string; model: string; rooftop: string; party_id: string }

export default function SignIn({ users, offline, devOff, onSignIn }: {
  users: Array<{ sub: string; name: string; role: string }> | null; offline: boolean; devOff: boolean; onSignIn: (sub: string) => void;
}) {
  const [door, setDoor] = useState<'choose' | 'customer'>('choose');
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
          : devOff ? <p role="alert" className="text-sm text-amber-300">Demo entry is off on this server. Staff sign in with the dealer group&apos;s single sign-on.</p>
          : door === 'choose' ? (
            <>
              <h1 className="text-3xl sm:text-4xl font-bold font-display tracking-tight">Who are you today?</h1>
              <p className="mt-2 text-sm text-[#AFAFAF]">See the same journey from both sides.</p>
              <div className="mt-8 grid gap-4 md:grid-cols-2">
                <button type="button" disabled={!users} onClick={() => onSignIn(users?.some((u) => u.sub === DEALER_IDENTITY) ? DEALER_IDENTITY : users?.[0]?.sub ?? '')}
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
                  <span className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-[#00897F]">Choose my car <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition" /></span>
                </button>
              </div>
            </>
          ) : <CustomerDoor onBack={() => setDoor('choose')} />}

        <p className="mt-10 flex items-center gap-2 text-xs text-[#AFAFAF]">
          <ShieldCheck className="w-4 h-4 text-[#00C3B4]" aria-hidden="true" />
          Demo with synthetic data. In production, staff use single sign-on and customers open their Garage from their dealer&apos;s email.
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
