/**
 * Service booking: slots, bay assignment, confirmation and DMS write-back.
 *
 * Slots are generated from each rooftop's service hours (local time) and bay count. A booking takes one bay for one
 * slot; a partial unique index on (rooftop, start, bay) for confirmed bookings makes double-booking impossible even
 * when two customers tap the same slot at the same moment (the loser retries the next free bay, or gets "taken").
 *
 * Every booking writes a DMS write-back job (dms_outbox) in the same transaction: the appointment must reach the
 * dealer's DMS (Tekion, or the Mock Tekion DMS in the demo) even if that system is down right now.
 */
import { randomUUID } from 'node:crypto';
import { all, get, run, tx, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';
import { ConsentError, enqueueOutbound } from './channel.ts';
import { kick } from './workers.ts';
import type { LinkContext } from './links.ts';

export const SLOT_MINUTES = 60;
/** Earliest bookable slot is at least this far ahead, so the service desk can prepare. */
export const LEAD_TIME_HOURS = 2;
export const BOOKING_WINDOW_DAYS = 14;

interface RooftopHours { id: string; name: string; tz: string; service_bays: number; open_hour: number; close_hour: number; open_days: string }

/* ---------- time zone helpers ---------- */

/** Offset (ms) of `tz` from UTC at instant `d`. */
function tzOffsetMs(d: Date, tz: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - d.getTime();
}

/** The UTC instant of local wall time y-m-d h:00 in `tz` (DST-safe: re-checks the offset at the result). */
export function zonedInstant(y: number, m: number, d: number, h: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h);
  let t = guess - tzOffsetMs(new Date(guess), tz);
  t = guess - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}

function localDateParts(d: Date, tz: string): { y: number; m: number; d: number; weekday: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, m: +p.month, d: +p.day, weekday };
}

/* ---------- slots ---------- */

export interface Slot { startsAt: string; endsAt: string; label: string; day: string; freeBays: number }

export async function availableSlots(db: Db, tenantId: string, rooftopId: string, days = 7): Promise<{ tz: string; slots: Slot[] }> {
  const r = await get<RooftopHours>(db, 'SELECT id, name, tz, service_bays, open_hour, close_hour, open_days FROM rooftops WHERE id = ? AND tenant_id = ?', rooftopId, tenantId);
  if (!r) return { tz: 'UTC', slots: [] };
  const now = clock.now();
  const earliest = now.getTime() + LEAD_TIME_HOURS * 3600_000;
  const horizon = Math.min(days, BOOKING_WINDOW_DAYS);
  const openDays = new Set(r.open_days.split(',').map(Number));
  const candidates: Date[] = [];
  for (let i = 0; i <= horizon; i++) {
    const day = localDateParts(new Date(now.getTime() + i * 86_400_000), r.tz);
    if (!openDays.has(day.weekday)) continue;
    for (let h = r.open_hour; h + SLOT_MINUTES / 60 <= r.close_hour; h++) {
      const start = zonedInstant(day.y, day.m, day.d, h, r.tz);
      if (start.getTime() >= earliest) candidates.push(start);
    }
  }
  if (!candidates.length) return { tz: r.tz, slots: [] };
  const taken = new Map((await all<{ starts_at: string; n: number }>(db,
    `SELECT starts_at, COUNT(*) AS n FROM bookings WHERE rooftop_id = ? AND status = 'confirmed' AND starts_at >= ? AND starts_at <= ? GROUP BY starts_at`,
    rooftopId, candidates[0].toISOString(), candidates[candidates.length - 1].toISOString())).map((x) => [x.starts_at, x.n]));
  const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: r.tz, weekday: 'short', month: 'short', day: 'numeric' });
  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: r.tz, hour: 'numeric', minute: '2-digit' });
  const slots = candidates
    .map((s) => ({ s, free: r.service_bays - (taken.get(s.toISOString()) ?? 0) }))
    .filter((x) => x.free > 0)
    .map(({ s, free }) => ({
      startsAt: s.toISOString(), endsAt: new Date(s.getTime() + SLOT_MINUTES * 60_000).toISOString(),
      day: dayFmt.format(s), label: timeFmt.format(s), freeBays: free,
    }));
  return { tz: r.tz, slots };
}

/** "+15550100" -> "(555) 0100" style for customer text; anything unrecognised is returned unchanged. */
const formatPhone = (p: string) => {
  const d = p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d.length === 7 ? `${d.slice(0, 3)}-${d.slice(3)}` : p;
};

/* ---------- booking ---------- */

export interface BookingRow {
  id: string; rooftop_id: string; ownership_id: string; vin: string; starts_at: string; ends_at: string; bay: number;
  services: string; milestone: string | null; status: string; dms_status: string; dms_appointment_id: string | null; created_at: string;
}

export type BookResult =
  | { ok: true; booking: BookingRow; local: string }
  | { ok: false; code: 409 | 422; error: string };

/**
 * Books a slot for the journey behind a customer link. Validates the slot against the rooftop calendar, assigns the
 * lowest free bay, queues the confirmation (email + in-app) and the DMS write-back, all in one transaction.
 */
export async function bookSlot(db: Db, link: LinkContext, input: { startsAt: string; services: string[]; milestone: string | null; source: 'garage' | 'staff' }): Promise<BookResult> {
  const start = new Date(input.startsAt);
  if (Number.isNaN(start.getTime())) return { ok: false, code: 422, error: 'startsAt must be an ISO timestamp' };
  const { slots, tz } = await availableSlots(db, link.tenantId, link.rooftopId, BOOKING_WINDOW_DAYS);
  if (!slots.some((s) => s.startsAt === start.toISOString())) return { ok: false, code: 409, error: 'that time is no longer available' };
  const existing = await get<{ id: string }>(db, `SELECT id FROM bookings WHERE ownership_id = ? AND status = 'confirmed' AND starts_at > ?`, link.ownershipId, clock.iso());
  if (existing) return { ok: false, code: 409, error: 'you already have an upcoming appointment; cancel or reschedule it first' };

  const veh = await get<{ vin: string; year: number; make: string; model: string }>(db,
    'SELECT v.vin, v.year, v.make, v.model FROM ownerships o JOIN vehicles v ON v.vin = o.vin WHERE o.id = ?', link.ownershipId);
  const roof = await get<{ name: string; service_bays: number; phone: string }>(db, 'SELECT name, service_bays, phone FROM rooftops WHERE id = ?', link.rooftopId);
  if (!veh || !roof) return { ok: false, code: 422, error: 'vehicle or dealership not found' };
  const end = new Date(start.getTime() + SLOT_MINUTES * 60_000);
  const services = input.services.slice(0, 10).map((s) => s.slice(0, 80));
  const local = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(start);

  for (let bay = 1; bay <= roof.service_bays; bay++) {
    const id = randomUUID();
    try {
      const booking = await tx(db, async () => {
        await run(db, `INSERT INTO bookings (id, tenant_id, rooftop_id, ownership_id, customer_id, vin, starts_at, ends_at, bay, services, milestone, status, source, dms_status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,'pending',?,?)`,
          id, link.tenantId, link.rooftopId, link.ownershipId, link.customerId, veh.vin, start.toISOString(), end.toISOString(), bay,
          JSON.stringify(services), input.milestone, input.source, clock.iso(), clock.iso());
        await run(db, `INSERT INTO dms_outbox (id, tenant_id, kind, ref_id, payload, status, created_at) VALUES (?,?,?,?,?,'pending',?)`,
          randomUUID(), link.tenantId, 'appointment.created', id, JSON.stringify({
            booking_id: id, rooftop_id: link.rooftopId, vin: veh.vin, starts_at: start.toISOString(), ends_at: end.toISOString(), bay, services,
          }), clock.iso());
        // A customer who books is engaged: reset the non-responder counter, and stop reminders for the booked work.
        await run(db, 'UPDATE ownerships SET unanswered_count = 0, updated_at = ? WHERE id = ?', clock.iso(), link.ownershipId);
        await run(db, `UPDATE opportunities SET status = 'expired', suppressed_by = 'booked', updated_at = ? WHERE ownership_id = ?
          AND status IN ('candidate','pending_approval') AND type IN ('D1','D1_WINBACK','D2_FOLLOWUP')`, clock.iso(), link.ownershipId);
        const body = `Your ${veh.year} ${veh.make} ${veh.model} is booked at ${roof.name} for ${local} (service bay ${bay}).`
          + (services.length ? ` Work: ${services.join(', ')}.` : '') + ` Need to change it? Use your Digital Garage or call ${formatPhone(roof.phone)}.`;
        try {
          await enqueueOutbound(db, {
            tenantId: link.tenantId, rooftopId: link.rooftopId, customerId: link.customerId, ownershipId: link.ownershipId, opportunityId: null,
            purpose: 'service', subject: `Booking confirmed: ${local}`, body,
          });
        } catch (err) {
          if (!(err instanceof ConsentError)) throw err; // no service consent: the booking stands, the garage still shows it
        }
        await audit(db, link.tenantId, `customer:${input.source}`, 'booking.created', id, { startsAt: start.toISOString(), bay });
        return (await get<BookingRow>(db, 'SELECT * FROM bookings WHERE id = ?', id))!;
      });
      kick('dispatch');
      kick('writeback');
      return { ok: true, booking, local };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') continue; // bay taken in the meantime: try the next bay
      throw err;
    }
  }
  return { ok: false, code: 409, error: 'that time was just taken; please pick another' };
}

export async function cancelBooking(db: Db, link: LinkContext, bookingId: string, actor: string): Promise<boolean> {
  return tx(db, async () => {
    const n = await run(db, `UPDATE bookings SET status = 'cancelled', updated_at = ? WHERE id = ? AND ownership_id = ? AND status = 'confirmed'`,
      clock.iso(), bookingId, link.ownershipId);
    if (!n) return false;
    await run(db, `INSERT INTO dms_outbox (id, tenant_id, kind, ref_id, payload, status, created_at) VALUES (?,?,?,?,?,'pending',?)`,
      randomUUID(), link.tenantId, 'appointment.cancelled', bookingId, JSON.stringify({ booking_id: bookingId }), clock.iso());
    await audit(db, link.tenantId, actor, 'booking.cancelled', bookingId, {});
    kick('writeback');
    return true;
  });
}

export async function journeyBookings(db: Db, ownershipId: string): Promise<BookingRow[]> {
  return all<BookingRow>(db, `SELECT * FROM bookings WHERE ownership_id = ? ORDER BY starts_at DESC LIMIT 20`, ownershipId);
}

/** iCalendar file for one booking, so the customer can add it to their calendar. */
export function bookingIcs(b: BookingRow, dealer: string, vehicle: string): string {
  const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s: string) => s.replace(/[\\,;]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TekOrbit//Service Booking//EN', 'BEGIN:VEVENT',
    `UID:${b.id}@tekorbit`, `DTSTAMP:${stamp(clock.iso())}`, `DTSTART:${stamp(b.starts_at)}`, `DTEND:${stamp(b.ends_at)}`,
    `SUMMARY:${esc(`Service: ${vehicle}`)}`, `LOCATION:${esc(dealer)}`,
    `DESCRIPTION:${esc(`Bay ${b.bay}. ${(JSON.parse(b.services) as string[]).join(', ')}`)}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}
