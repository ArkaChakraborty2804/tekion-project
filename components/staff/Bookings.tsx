'use client';
/**
 * Service calendar: upcoming appointments customers booked in their Digital Garage, by day and bay, with the DMS
 * write-back status (pending until the dealer's DMS confirms; synced with its appointment id).
 */
import { CalendarDays, CheckCircle2, Clock3, XCircle } from 'lucide-react';
import { useStaff, useLoad } from './context';
import { Card, CardHeader, cx, Empty, Loading, PageTitle, Pill } from '../ui/kit';

interface Booking {
  id: string; tz: string; starts_at: string; ends_at: string; bay: number; services: string[]; milestone: string | null; status: string;
  dms_status: 'pending' | 'synced' | 'failed'; dms_appointment_id: string | null; year: number; make: string; model: string; full_name: string | null;
}

// Appointment times are shown in the dealership's own time zone, wherever the staff member is.
const dayKey = (iso: string, tz: string) => new Date(iso).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: tz });
const time = (iso: string, tz: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' });

export default function Bookings() {
  const { api } = useStaff();
  const { data, error } = useLoad(() => api<{ items: Booking[] }>('/api/bookings'));
  if (!data) return <Loading error={error} />;
  const items = data.items.filter((b) => b.status === 'confirmed');
  const days = [...new Map(items.map((b) => [dayKey(b.starts_at, b.tz), [] as Booking[]])).keys()];
  const byDay = new Map(days.map((d) => [d, items.filter((b) => dayKey(b.starts_at, b.tz) === d)]));
  const synced = items.filter((b) => b.dms_status === 'synced').length;

  return (
    <div className="space-y-5">
      <PageTitle title="Service calendar" subtitle="Appointments booked by customers in their Digital Garage (next 14 days). Each one is written back to the dealer's DMS so the bay is reserved there too." />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Booked</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{items.length}</p></Card>
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Reserved in DMS</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{synced}<span className="text-sm text-slate-400"> / {items.length}</span></p></Card>
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Days with bookings</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{days.length}</p></Card>
      </div>
      {!items.length ? <Empty icon={CalendarDays} title="No upcoming appointments" note="Open a customer's Digital Garage from Customer 360 and book a slot; it appears here within seconds." /> : (
        days.map((d) => (
          <Card key={d} className="p-5">
            <CardHeader title={d} subtitle={`${byDay.get(d)!.length} appointment(s)`} />
            <ul className="mt-4 divide-y divide-slate-100 dark:divide-white/5">
              {byDay.get(d)!.map((b) => (
                <li key={b.id} className="py-3 flex flex-wrap items-center gap-4">
                  <span className="w-28 font-mono-tabular text-sm font-semibold text-slate-900 dark:text-white">{time(b.starts_at, b.tz)}</span>
                  <span className="px-2 py-0.5 rounded-md bg-[#222630] dark:bg-white/10 text-white text-[11px] font-semibold font-mono-tabular">Bay {b.bay}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-slate-900 dark:text-white">{b.year} {b.make} {b.model}<span className="font-normal text-slate-500 dark:text-slate-400"> · {b.full_name ?? 'Customer'}</span></p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{b.milestone ? `${b.milestone}: ` : ''}{b.services.join(', ') || 'Service visit'}</p>
                  </div>
                  <DmsStatus b={b} />
                </li>
              ))}
            </ul>
          </Card>
        ))
      )}
    </div>
  );
}

function DmsStatus({ b }: { b: Booking }) {
  if (b.dms_status === 'synced') return <Pill tone="emerald"><CheckCircle2 className="w-3 h-3" aria-hidden="true" /> In DMS · {b.dms_appointment_id}</Pill>;
  if (b.dms_status === 'failed') return <Pill tone="rose"><XCircle className="w-3 h-3" aria-hidden="true" /> DMS write-back failed</Pill>;
  return <span className={cx('inline-flex items-center gap-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400')}><Clock3 className="w-3 h-3" aria-hidden="true" /> Sending to DMS…</span>;
}
