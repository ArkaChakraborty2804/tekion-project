'use client';

/**
 * DMS Simulator console. A dealership's view of its own system: sell cars, run the service desk, issue recalls, and
 * watch the appointment book fill up as TekOrbit writes bookings back. Every action fires a signed webhook; the
 * webhook log shows exactly what crossed the wire and how TekOrbit answered.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, CalendarCheck, Car, CheckCircle2, ChevronRight, CircleDot, Gauge, KeyRound, Play, Plus,
  RefreshCw, Repeat, ShieldAlert, ShieldCheck, Wrench, XCircle, type LucideIcon,
} from 'lucide-react';

type Vehicle = { vin: string; make: string; model: string; year: number; odometer: number; odometer_at: string; rooftop_id: string; sold_at: string;
  warranty_end_date: string | null; loan_end_date: string | null; status: string; party_id: string; name: string; email: string | null };
type RO = { ro_id: string; vin: string; status: string; complaint: string; opened_at: string; closed_at: string | null; csat: number | null; make: string; model: string; year: number };
type Recall = { campaign: string; component: string; summary: string; vins: string; issued_at: string };
type Appt = { booking_id: string; dms_id: string; vin: string; rooftop_id: string; starts_at: string; bay: number; services: string; status: string; make: string | null; model: string | null; year: number | null; name: string | null; received_at: string };
type Log = { id: number; direction: 'in' | 'out'; kind: string; event_id: string | null; label: string; status_code: number | null; response: string | null; created_at: string };
type Preset = { id: string; title: string; month: number; expect: string };
interface State { tekorbitUrl: string; rooftops: Array<{ id: string; name: string; tz: string }>; catalog: Record<string, string[]>; presets: Preset[]; vehicles: Vehicle[]; repairOrders: RO[]; recalls: Recall[]; appointments: Appt[]; log: Log[] }

type Tab = 'fleet' | 'service' | 'recalls' | 'appointments' | 'journeys' | 'security' | 'log';
const NAV: Array<{ id: Tab; label: string; Icon: LucideIcon }> = [
  { id: 'journeys', label: 'Journey presets', Icon: Play },
  { id: 'fleet', label: 'Sales & fleet', Icon: Car },
  { id: 'service', label: 'Service desk', Icon: Wrench },
  { id: 'recalls', label: 'Recalls', Icon: AlertTriangle },
  { id: 'appointments', label: 'Appointment book', Icon: CalendarCheck },
  { id: 'security', label: 'Security tests', Icon: ShieldAlert },
  { id: 'log', label: 'Webhook log', Icon: Activity },
];

const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
/** Appointment times in the dealership's own time zone. */
const fmtAt = (iso: string, tz: string) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' });
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
const miles = (n: number) => `${n.toLocaleString('en-US')} mi`;

async function act(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch('/api/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({ error: 'bad response' }));
  if (!res.ok) throw new Error(String(out.error ?? `HTTP ${res.status}`));
  return out;
}

/* ---------- small UI kit ---------- */

const btn = {
  primary: 'inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg bg-tk-ink text-white text-sm font-medium hover:bg-black disabled:opacity-40 disabled:cursor-not-allowed transition-colors',
  accent: 'inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg bg-tk-teal text-tk-black text-sm font-semibold hover:bg-tk-teal-dark disabled:opacity-40 transition-colors',
  ghost: 'inline-flex items-center justify-center gap-2 h-8 px-3 rounded-lg border border-tk-border-2 bg-white text-tk-ink text-xs font-medium hover:border-tk-ink disabled:opacity-40 transition-colors',
};
const input = 'h-9 w-full rounded-lg border border-tk-border-2 bg-white px-3 text-sm text-tk-ink placeholder:text-[#999] focus:border-tk-teal focus:outline-none';

function Card({ title, subtitle, action, children, className }: { title?: string; subtitle?: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-xl border border-tk-border bg-white', className)}>
      {title ? (
        <header className="flex items-start justify-between gap-3 border-b border-tk-border px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold text-tk-ink">{title}</h2>
            {subtitle ? <p className="mt-0.5 text-xs text-tk-muted">{subtitle}</p> : null}
          </div>
          {action}
        </header>
      ) : null}
      <div className="p-5">{children}</div>
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block"><span className="mb-1 block text-xs font-medium text-tk-muted">{label}</span>{children}</label>;
}

function StatusPill({ code }: { code: number | null }) {
  if (code === null || code === 0) return <span className="inline-flex items-center gap-1 rounded-full bg-[#f3f3f3] px-2 py-0.5 text-[11px] font-medium text-tk-muted">no response</span>;
  const ok = code >= 200 && code < 300;
  return <span className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular', ok ? 'bg-tk-teal-subtle text-[#00796f]' : 'bg-[#fee2e2] text-[#7f1d1d]')}>{code}</span>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed border-tk-border-2 px-4 py-8 text-center text-sm text-tk-muted">{children}</p>;
}

/* ---------- console ---------- */

export default function Console() {
  const [state, setState] = useState<State | null>(null);
  const [tab, setTab] = useState<Tab>('journeys');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (res.ok) setState(await res.json());
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [load]);

  const run = useCallback(async (label: string, body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const out = await act(body);
      const codes = [out.status, ...(Array.isArray(out.steps) ? out.steps : [])].filter((x) => typeof x === 'number') as number[];
      const failed = codes.some((c) => c < 200 || c >= 300);
      setToast({ ok: !failed, text: failed ? `${label}: TekOrbit answered ${codes.join(', ')}` : `${label}: delivered to TekOrbit` });
      await load();
      return out;
    } catch (e) {
      setToast({ ok: false, text: `${label}: ${(e as Error).message}` });
      return null;
    } finally {
      setBusy(false);
      setTimeout(() => setToast(null), 4500);
    }
  }, [load]);

  const lastOut = state?.log.find((l) => l.direction === 'out');
  const connected = lastOut ? (lastOut.status_code ?? 0) > 0 : null;
  const active = state?.vehicles.filter((v) => v.status === 'active') ?? [];

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 bg-tk-black px-5 text-tk-warm">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-tk-teal text-tk-black"><KeyRound size={16} strokeWidth={2.5} aria-hidden /></span>
          <div className="leading-tight">
            <p className="text-sm font-semibold">DMS Simulator</p>
            <p className="text-[11px] text-tk-warm-2/80">Stands in for the dealer DMS (Tekion APC) · synthetic data only</p>
          </div>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-white/10 bg-tk-panel px-3 py-1.5 text-xs">
          <CircleDot size={12} className={connected === null ? 'text-tk-warm-2' : connected ? 'text-tk-teal' : 'text-tk-error'} aria-hidden />
          <span className="text-tk-warm-2">Webhooks to</span>
          <span className="tabular text-tk-warm">{state?.tekorbitUrl ?? '…'}</span>
        </div>
      </header>

      <div className="flex flex-1">
        <nav aria-label="Sections" className="w-60 shrink-0 border-r border-tk-border bg-white p-3">
          {NAV.map(({ id, label, Icon }) => {
            const count = id === 'appointments' ? state?.appointments.filter((a) => a.status === 'booked').length
              : id === 'service' ? state?.repairOrders.filter((r) => r.status === 'open').length
              : id === 'fleet' ? active.length : undefined;
            return (
              <button key={id} type="button" onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}
                className={cx('mb-0.5 flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors',
                  tab === id ? 'bg-tk-teal-subtle font-semibold text-tk-ink' : 'text-tk-muted hover:bg-tk-bg hover:text-tk-ink')}>
                <Icon size={16} className={tab === id ? 'text-tk-teal-dark' : ''} aria-hidden />
                <span className="flex-1 text-left">{label}</span>
                {count ? <span className="tabular text-xs text-tk-muted">{count}</span> : null}
              </button>
            );
          })}
        </nav>

        <main className="flex-1 p-6 max-w-[1280px]">
          {!state ? <p className="text-sm text-tk-muted">Loading…</p> : (
            <>
              {tab === 'journeys' && <Journeys state={state} busy={busy} run={run} />}
              {tab === 'fleet' && <Fleet state={state} busy={busy} run={run} />}
              {tab === 'service' && <Service state={state} busy={busy} run={run} />}
              {tab === 'recalls' && <Recalls state={state} busy={busy} run={run} />}
              {tab === 'appointments' && <Appointments state={state} />}
              {tab === 'security' && <Security state={state} busy={busy} run={run} />}
              {tab === 'log' && <LogView log={state.log} />}
            </>
          )}
        </main>
      </div>

      {toast ? (
        <div role="status" aria-live="polite" className={cx('fixed bottom-5 right-5 z-30 flex max-w-md items-start gap-2 rounded-xl px-4 py-3 text-sm shadow-lg',
          toast.ok ? 'bg-tk-black text-tk-warm' : 'bg-tk-error text-white')}>
          {toast.ok ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-tk-teal" aria-hidden /> : <XCircle size={16} className="mt-0.5 shrink-0" aria-hidden />}
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  );
}

type Props = { state: State; busy: boolean; run: (label: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | null> };

function PageTitle({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-5">
      <h1 className="text-2xl font-semibold tracking-tight text-tk-ink">{title}</h1>
      <p className="mt-1 max-w-3xl text-sm text-tk-muted">{children}</p>
    </div>
  );
}

/* ---------- journeys (deck slide 8) ---------- */

function Journeys({ state, busy, run }: Props) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  return (
    <>
      <PageTitle title="Journey presets">
        Each preset creates a customer and a car at one point of a five-year ownership, with its history dated in the past, and sends
        the matching DMS events to TekOrbit. Add your own email to receive the messages TekOrbit sends.
      </PageTitle>
      <Card className="mb-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Customer name (optional)"><input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Random synthetic name" /></Field>
          <Field label="Customer email (optional, to receive real emails)"><input className={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.test" /></Field>
        </div>
      </Card>
      <ol className="relative grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {state.presets.map((p) => (
          <li key={p.id} className="flex flex-col rounded-xl border border-tk-border bg-white p-5">
            <div className="mb-3 flex items-center justify-between">
              <span className="rounded-full bg-tk-ink px-2.5 py-0.5 text-[11px] font-semibold text-white tabular">Month {p.month}</span>
              <span className="h-2 w-2 rounded-full bg-tk-teal" aria-hidden />
            </div>
            <h3 className="text-[15px] font-semibold text-tk-ink">{p.title}</h3>
            <p className="mt-1 flex-1 text-sm text-tk-muted">TekOrbit should: {p.expect}.</p>
            <button type="button" disabled={busy} className={cx(btn.primary, 'mt-4')}
              onClick={() => void run(p.title, { action: 'preset', preset: p.id, name, email })}>
              <Play size={14} aria-hidden /> Run preset
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}

/* ---------- sales & fleet ---------- */

function Fleet({ state, busy, run }: Props) {
  const makes = Object.keys(state.catalog);
  const [make, setMake] = useState(makes[0]);
  const [model, setModel] = useState(state.catalog[makes[0]][0]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [marketing, setMarketing] = useState(true);
  const [miles2, setMiles2] = useState<Record<string, string>>({});
  const vehicles = state.vehicles;

  return (
    <>
      <PageTitle title="Sales & fleet">
        Selling a car sends <code className="tabular text-tk-ink">deal.funded</code> with the customer&apos;s consent captured at the sale. Mileage updates send
        <code className="tabular text-tk-ink"> vehicle.updated</code>; reselling a car to someone else or ending ownership closes the previous owner&apos;s journey.
      </PageTitle>
      <Card title="Sell a car" subtitle="Deal desk" className="mb-5">
        <div className="grid gap-3 md:grid-cols-6">
          <Field label="Make">
            <select className={input} value={make} onChange={(e) => { setMake(e.target.value); setModel(state.catalog[e.target.value][0]); }}>
              {makes.map((m) => <option key={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="Model">
            <select className={input} value={model} onChange={(e) => setModel(e.target.value)}>
              {state.catalog[make].map((m) => <option key={m}>{m}</option>)}
            </select>
          </Field>
          <div className="md:col-span-2"><Field label="Customer name"><input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Random synthetic name" /></Field></div>
          <div className="md:col-span-2"><Field label="Email"><input className={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.test" /></Field></div>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm text-tk-ink">
            <input type="checkbox" checked={marketing} onChange={(e) => setMarketing(e.target.checked)} className="h-4 w-4 accent-[#00c3b4]" />
            Customer agreed to offers (marketing consent)
          </label>
          <button type="button" disabled={busy} className={btn.accent}
            onClick={() => void run('Car sold', { action: 'sell', make, model, name, email, marketingConsent: marketing })}>
            <Plus size={15} aria-hidden /> Fund deal
          </button>
        </div>
      </Card>

      <Card title="Fleet" subtitle={`${vehicles.filter((v) => v.status === 'active').length} active vehicles`}>
        {!vehicles.length ? <Empty>No vehicles yet. Fund a deal or run a journey preset.</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-tk-border text-left text-xs text-tk-muted">
                <th className="py-2 pr-3 font-medium">Vehicle</th><th className="py-2 pr-3 font-medium">Owner</th><th className="py-2 pr-3 font-medium">Sold</th>
                <th className="py-2 pr-3 font-medium">Odometer</th><th className="py-2 font-medium text-right">Actions</th>
              </tr></thead>
              <tbody>
                {vehicles.map((v) => (
                  <tr key={v.vin} className={cx('border-b border-tk-border last:border-0 align-middle', v.status !== 'active' && 'opacity-50')}>
                    <td className="py-3 pr-3"><p className="font-medium text-tk-ink">{v.year} {v.make} {v.model}</p><p className="tabular text-[11px] text-tk-muted">{v.vin}</p></td>
                    <td className="py-3 pr-3"><p className="text-tk-ink">{v.name}</p><p className="text-[11px] text-tk-muted">{v.email}</p></td>
                    <td className="py-3 pr-3 text-tk-muted">{day(v.sold_at)}</td>
                    <td className="py-3 pr-3 tabular text-tk-ink">{miles(v.odometer)}</td>
                    <td className="py-3">
                      {v.status === 'active' ? (
                        <div className="flex items-center justify-end gap-2">
                          <input aria-label={`New odometer for ${v.vin}`} className={cx(input, 'h-8 w-28 text-xs')} inputMode="numeric" placeholder={String(v.odometer + 1000)}
                            value={miles2[v.vin] ?? ''} onChange={(e) => setMiles2({ ...miles2, [v.vin]: e.target.value.replace(/\D/g, '') })} />
                          <button type="button" className={btn.ghost} disabled={busy || !miles2[v.vin]}
                            onClick={() => void run('Mileage update', { action: 'mileage', vin: v.vin, odometer: Number(miles2[v.vin]) }).then(() => setMiles2({ ...miles2, [v.vin]: '' }))}>
                            <Gauge size={13} aria-hidden /> Update
                          </button>
                          <button type="button" className={btn.ghost} disabled={busy} onClick={() => void run('Resale', { action: 'resell', vin: v.vin })}>
                            <Repeat size={13} aria-hidden /> Resell
                          </button>
                        </div>
                      ) : <p className="text-right text-xs text-tk-muted">Ownership ended</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

/* ---------- service desk ---------- */

function Service({ state, busy, run }: Props) {
  const active = state.vehicles.filter((v) => v.status === 'active');
  const [vin, setVin] = useState('');
  const [complaint, setComplaint] = useState('');
  const open = state.repairOrders.filter((r) => r.status === 'open');
  const closed = state.repairOrders.filter((r) => r.status === 'closed').slice(0, 10);
  return (
    <>
      <PageTitle title="Service desk">
        Open a repair order when a car comes in; closing it sends <code className="tabular text-tk-ink">ro.closed</code> with the rating, declined work,
        recall repairs and the technician&apos;s story, which TekOrbit learns from.
      </PageTitle>
      <Card title="Open a repair order" className="mb-5">
        <div className="grid gap-3 md:grid-cols-[1fr_2fr_auto] md:items-end">
          <Field label="Vehicle">
            <select className={input} value={vin} onChange={(e) => setVin(e.target.value)}>
              <option value="">Choose a vehicle…</option>
              {active.map((v) => <option key={v.vin} value={v.vin}>{v.year} {v.make} {v.model} · {v.name}</option>)}
            </select>
          </Field>
          <Field label="Customer concern"><input className={input} value={complaint} onChange={(e) => setComplaint(e.target.value)} placeholder="e.g. Brakes squeal when stopping slowly" /></Field>
          <button type="button" className={btn.primary} disabled={busy || !vin}
            onClick={() => void run('Repair order opened', { action: 'ro.open', vin, complaint }).then(() => { setComplaint(''); })}>
            <Wrench size={14} aria-hidden /> Open RO
          </button>
        </div>
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Open repair orders" subtitle="Close one to notify TekOrbit">
          {!open.length ? <Empty>No open repair orders.</Empty> : <div className="space-y-4">{open.map((r) => <CloseRo key={r.ro_id} ro={r} busy={busy} run={run} recalls={state.recalls} />)}</div>}
        </Card>
        <Card title="Recently closed">
          {!closed.length ? <Empty>Nothing closed yet.</Empty> : (
            <ul className="divide-y divide-tk-border">{closed.map((r) => (
              <li key={r.ro_id} className="flex items-center justify-between py-2.5 text-sm">
                <div><p className="font-medium text-tk-ink">{r.year} {r.make} {r.model}</p><p className="text-xs text-tk-muted">{r.ro_id} · {r.complaint || 'Routine service'}</p></div>
                <span className="text-xs text-tk-muted">{fmt(r.closed_at)}{r.csat ? ` · CSAT ${r.csat}` : ''}</span>
              </li>))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

function CloseRo({ ro, busy, run, recalls }: { ro: RO; recalls: Recall[] } & Pick<Props, 'busy' | 'run'>) {
  const [csat, setCsat] = useState('5');
  const [odometer, setOdometer] = useState('');
  const [declined, setDeclined] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [repair, setRepair] = useState('');
  const [laborCode, setLaborCode] = useState('');
  const [override, setOverride] = useState(false);
  const applicable = recalls.filter((r) => (JSON.parse(r.vins) as string[]).includes(ro.vin));
  const [recallDone, setRecallDone] = useState<string[]>([]);
  return (
    <div className="rounded-lg border border-tk-border p-4">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div><p className="font-medium text-tk-ink">{ro.year} {ro.make} {ro.model}</p><p className="text-xs text-tk-muted">{ro.ro_id} · opened {fmt(ro.opened_at)}</p></div>
        {ro.complaint ? <p className="max-w-[55%] text-right text-xs italic text-tk-muted">“{ro.complaint}”</p> : null}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Odometer out"><input className={input} inputMode="numeric" value={odometer} onChange={(e) => setOdometer(e.target.value.replace(/\D/g, ''))} placeholder="unchanged" /></Field>
        <Field label="Customer rating"><select className={input} value={csat} onChange={(e) => setCsat(e.target.value)}>{['5', '4', '3', '2', '1'].map((n) => <option key={n}>{n}</option>)}</select></Field>
        <Field label="Declined work"><input className={input} value={declined} onChange={(e) => setDeclined(e.target.value)} placeholder="comma separated" /></Field>
      </div>
      {ro.complaint ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <Field label="Technician diagnosis"><input className={input} value={diagnosis} onChange={(e) => setDiagnosis(e.target.value)} placeholder="Front pads worn to indicator" /></Field>
          <Field label="Repair done"><input className={input} value={repair} onChange={(e) => setRepair(e.target.value)} placeholder="Replaced front pads" /></Field>
          <Field label="Labor code"><input className={input} value={laborCode} onChange={(e) => setLaborCode(e.target.value.toUpperCase())} placeholder="BRK-FRT-PAD" /></Field>
        </div>
      ) : null}
      {applicable.length ? (
        <div className="mt-3 flex flex-wrap gap-3 text-sm">{applicable.map((r) => (
          <label key={r.campaign} className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 accent-[#00c3b4]" checked={recallDone.includes(r.campaign)}
              onChange={(e) => setRecallDone(e.target.checked ? [...recallDone, r.campaign] : recallDone.filter((x) => x !== r.campaign))} />
            Recall {r.campaign} repaired
          </label>))}
        </div>
      ) : null}
      <div className="mt-4 flex items-center justify-between gap-3">
        {ro.complaint ? (
          <label className="flex items-center gap-2 text-xs text-tk-muted">
            <input type="checkbox" className="h-4 w-4 accent-[#00c3b4]" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            Technician disagreed with the AI&apos;s prediction
          </label>
        ) : <span />}
        <button type="button" className={btn.primary} disabled={busy}
          onClick={() => void run(`RO ${ro.ro_id} closed`, { action: 'ro.close', roId: ro.ro_id, csat: Number(csat), odometer: Number(odometer) || undefined,
            declined: declined.split(',').map((s) => s.trim()).filter(Boolean), recallsCompleted: recallDone, diagnosis, repair, laborCode, override })}>
          <CheckCircle2 size={14} aria-hidden /> Close RO
        </button>
      </div>
    </div>
  );
}

/* ---------- recalls ---------- */

function Recalls({ state, busy, run }: Props) {
  const active = state.vehicles.filter((v) => v.status === 'active');
  const [campaign, setCampaign] = useState('SIM-26V-101');
  const [component, setComponent] = useState('SERVICE BRAKES, HYDRAULIC');
  const [summary, setSummary] = useState('The brake master cylinder may leak, which can increase stopping distance.');
  const [picked, setPicked] = useState<string[]>([]);
  const byModel = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const v of active) m.set(`${v.year} ${v.make} ${v.model}`, [...(m.get(`${v.year} ${v.make} ${v.model}`) ?? []), v.vin]);
    return [...m.entries()];
  }, [active]);
  return (
    <>
      <PageTitle title="Recalls">
        The manufacturer confirms which exact VINs are affected. Issuing a recall sends <code className="tabular text-tk-ink">recall.issued</code>; TekOrbit sends the
        fixed safety notice immediately and opens an urgent case for an advisor. A repair order that completes the recall closes it.
      </PageTitle>
      <div className="grid gap-5 xl:grid-cols-[1.2fr_1fr]">
        <Card title="Issue a recall">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Campaign number"><input className={input} value={campaign} onChange={(e) => setCampaign(e.target.value.toUpperCase())} /></Field>
            <Field label="Component"><input className={input} value={component} onChange={(e) => setComponent(e.target.value.toUpperCase())} /></Field>
          </div>
          <div className="mt-3"><Field label="Summary"><textarea className={cx(input, 'h-20 py-2')} value={summary} onChange={(e) => setSummary(e.target.value)} /></Field></div>
          <p className="mb-2 mt-4 text-xs font-medium text-tk-muted">Affected vehicles</p>
          {!byModel.length ? <Empty>Sell some cars first.</Empty> : (
            <div className="max-h-64 space-y-2 overflow-auto">
              {byModel.map(([label, vins]) => {
                const all = vins.every((v) => picked.includes(v));
                return (
                  <label key={label} className="flex items-center justify-between rounded-lg border border-tk-border px-3 py-2 text-sm">
                    <span className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-[#00c3b4]" checked={all}
                      onChange={(e) => setPicked(e.target.checked ? [...new Set([...picked, ...vins])] : picked.filter((p) => !vins.includes(p)))} />{label}</span>
                    <span className="tabular text-xs text-tk-muted">{vins.length} VIN{vins.length > 1 ? 's' : ''}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="mt-4 flex justify-end">
            <button type="button" className={cx(btn.primary, '!bg-tk-error hover:!bg-[#b91c1c]')} disabled={busy || !picked.length}
              onClick={() => void run(`Recall ${campaign}`, { action: 'recall', campaign, component, summary, remedy: 'Dealer will repair at no charge.', vins: picked }).then(() => setPicked([]))}>
              <AlertTriangle size={14} aria-hidden /> Issue recall to {picked.length} vehicle{picked.length === 1 ? '' : 's'}
            </button>
          </div>
        </Card>
        <Card title="Issued recalls">
          {!state.recalls.length ? <Empty>No recalls issued.</Empty> : (
            <ul className="space-y-3">{state.recalls.map((r) => (
              <li key={r.campaign} className="rounded-lg border border-tk-border p-3">
                <div className="flex items-center justify-between"><p className="tabular text-sm font-semibold text-tk-ink">{r.campaign}</p><span className="text-xs text-tk-muted">{fmt(r.issued_at)}</span></div>
                <p className="text-xs font-medium text-tk-error">{r.component}</p>
                <p className="mt-1 text-xs text-tk-muted">{r.summary}</p>
                <p className="mt-1 text-[11px] text-tk-muted">{(JSON.parse(r.vins) as string[]).length} vehicle(s)</p>
              </li>))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

/* ---------- appointment book (write-back from TekOrbit) ---------- */

function Appointments({ state }: { state: State }) {
  const appts = state.appointments;
  return (
    <>
      <PageTitle title="Appointment book">
        Bookings customers make in TekOrbit&apos;s Digital Garage arrive here through the signed write-back API: the bay is reserved in the DMS.
      </PageTitle>
      <Card title="Service appointments" subtitle={`${appts.filter((a) => a.status === 'booked').length} booked`}>
        {!appts.length ? <Empty>No appointments yet. Book a slot in a customer&apos;s Digital Garage; it appears here within seconds.</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b border-tk-border text-left text-xs text-tk-muted">
              <th className="py-2 pr-3 font-medium">When</th><th className="py-2 pr-3 font-medium">Bay</th><th className="py-2 pr-3 font-medium">Vehicle</th>
              <th className="py-2 pr-3 font-medium">Work</th><th className="py-2 pr-3 font-medium">DMS id</th><th className="py-2 font-medium">Status</th>
            </tr></thead>
            <tbody>{appts.map((a) => (
              <tr key={a.booking_id} className={cx('border-b border-tk-border last:border-0', a.status === 'cancelled' && 'opacity-50')}>
                <td className="py-3 pr-3 font-medium text-tk-ink">{fmtAt(a.starts_at, state.rooftops.find((r) => r.id === a.rooftop_id)?.tz ?? 'UTC')}</td>
                <td className="py-3 pr-3"><span className="rounded-md bg-tk-ink px-2 py-0.5 text-xs font-semibold text-white tabular">Bay {a.bay}</span></td>
                <td className="py-3 pr-3">{a.year ? `${a.year} ${a.make} ${a.model}` : a.vin}<p className="text-[11px] text-tk-muted">{a.name ?? ''}</p></td>
                <td className="py-3 pr-3 text-xs text-tk-muted">{(JSON.parse(a.services) as string[]).join(', ') || '—'}</td>
                <td className="py-3 pr-3 tabular text-xs">{a.dms_id}</td>
                <td className="py-3">{a.status === 'booked'
                  ? <span className="inline-flex items-center gap-1 rounded-full bg-tk-teal-subtle px-2 py-0.5 text-[11px] font-semibold text-[#00796f]"><CheckCircle2 size={11} aria-hidden /> Reserved</span>
                  : <span className="text-xs text-tk-muted">Cancelled</span>}</td>
              </tr>))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

/* ---------- security tests ---------- */

function Security({ state, busy, run }: Props) {
  const tests: Array<{ kind: string; title: string; detail: string; expect: string }> = [
    { kind: 'duplicate', title: 'Replay the same event', detail: 'Sends one event twice with the same event id.', expect: '202 both times, second marked duplicate (ignored)' },
    { kind: 'tampered', title: 'Wrong signature', detail: 'Signs the event with a secret TekOrbit does not know.', expect: '401 bad signature' },
    { kind: 'stale', title: 'Old timestamp', detail: 'Signs correctly but with a timestamp 15 minutes old.', expect: '401 stale timestamp' },
  ];
  const recent = state.log.filter((l) => l.label.startsWith('Security test')).slice(0, 6);
  return (
    <>
      <PageTitle title="Security tests">
        TekOrbit only accepts events signed with the shared secret, within 5 minutes, and processes each event id once. These buttons send bad requests on purpose.
      </PageTitle>
      <div className="mb-5 grid gap-3 md:grid-cols-3">
        {tests.map((t) => (
          <div key={t.kind} className="flex flex-col rounded-xl border border-tk-border bg-white p-5">
            <ShieldCheck size={18} className="mb-2 text-tk-teal-dark" aria-hidden />
            <h3 className="text-[15px] font-semibold text-tk-ink">{t.title}</h3>
            <p className="mt-1 text-sm text-tk-muted">{t.detail}</p>
            <p className="mt-2 flex-1 text-xs text-tk-ink">Expected: <span className="tabular">{t.expect}</span></p>
            <button type="button" className={cx(btn.primary, 'mt-4')} disabled={busy}
              onClick={() => void run(t.title, { action: 'security', kind: t.kind })}><ChevronRight size={14} aria-hidden /> Send</button>
          </div>
        ))}
      </div>
      <Card title="Results">{!recent.length ? <Empty>Run a test to see TekOrbit&apos;s answer.</Empty> : <LogTable log={recent} />}</Card>
    </>
  );
}

/* ---------- webhook log ---------- */

function LogView({ log }: { log: Log[] }) {
  return (
    <>
      <PageTitle title="Webhook log">Every request between this DMS and TekOrbit: events sent out, write-backs received, and the response to each.</PageTitle>
      <Card title="Traffic" action={<span className="flex items-center gap-1 text-xs text-tk-muted"><RefreshCw size={12} aria-hidden /> live</span>}>
        {!log.length ? <Empty>No traffic yet.</Empty> : <LogTable log={log} />}
      </Card>
    </>
  );
}

function LogTable({ log }: { log: Log[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-tk-border text-left text-xs text-tk-muted">
          <th className="py-2 pr-3 font-medium">Time</th><th className="py-2 pr-3 font-medium">Direction</th><th className="py-2 pr-3 font-medium">Type</th>
          <th className="py-2 pr-3 font-medium">What</th><th className="py-2 pr-3 font-medium">Response</th>
        </tr></thead>
        <tbody>{log.map((l) => (
          <tr key={l.id} className="border-b border-tk-border last:border-0 align-top">
            <td className="py-2.5 pr-3 whitespace-nowrap text-xs text-tk-muted">{fmt(l.created_at)}</td>
            <td className="py-2.5 pr-3"><span className={cx('rounded-md px-1.5 py-0.5 text-[11px] font-semibold', l.direction === 'out' ? 'bg-tk-ink text-white' : 'bg-tk-teal text-tk-black')}>
              {l.direction === 'out' ? 'DMS → TekOrbit' : 'TekOrbit → DMS'}</span></td>
            <td className="py-2.5 pr-3 tabular text-xs text-tk-ink">{l.kind}</td>
            <td className="py-2.5 pr-3 text-tk-ink">{l.label}</td>
            <td className="py-2.5 pr-3"><div className="flex items-center gap-2"><StatusPill code={l.status_code} />
              <span className="max-w-[18rem] truncate tabular text-[11px] text-tk-muted" title={l.response ?? ''}>{l.response}</span></div></td>
          </tr>))}
        </tbody>
      </table>
    </div>
  );
}
