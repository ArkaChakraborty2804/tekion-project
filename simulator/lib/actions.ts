/**
 * Dealership operations. Each one changes the simulator's own records, then tells TekOrbit what happened through a
 * signed webhook, exactly as a DMS integration would. Lifecycle presets (slide 8 of the deck) create a car at a given
 * point of its ownership, with history dated in the past, so every journey stage can be shown without a time machine.
 */
import { randomUUID } from 'node:crypto';
import { ROOFTOPS } from './config';
import { now, one, query } from './db';
import { sendEvent, type SendMode } from './tekorbit';
import { addDays, addMonths, CATALOG, dateOnly, partyId, personName, phone, pick, testEmail, vin as newVin } from './synthetic';
import type { CustomerPayload } from './contract';

type Customer = { party_id: string; name: string; email: string | null; phone: string | null; language: string; tz: string; rooftop_id: string; marketing_consent: boolean };
type Vehicle = { vin: string; make: string; model: string; year: number; odometer: number; odometer_at: string; owner_party_id: string; rooftop_id: string;
  sold_at: string; warranty_end_date: string | null; loan_end_date: string | null; insurance_renewal_date: string | null };

export class ActionError extends Error {}

const rooftopFor = (make: string) => ROOFTOPS.find((r) => (r.makes as readonly string[]).includes(make)) ?? ROOFTOPS[0];

const customerPayload = (c: Customer): CustomerPayload => ({
  name: c.name, phone: c.phone ?? undefined, email: c.email ?? undefined, language: c.language, tz: c.tz,
  consents: { service: true, marketing: c.marketing_consent },
});

async function getVehicle(vin: string): Promise<{ v: Vehicle; c: Customer }> {
  const v = await one<Vehicle>(`SELECT * FROM vehicles WHERE vin = ? AND status = 'active'`, vin);
  if (!v) throw new ActionError('vehicle not found');
  const c = (await one<Customer>('SELECT * FROM customers WHERE party_id = ?', v.owner_party_id))!;
  return { v, c };
}

/* ---------- deals ---------- */

export interface SellInput {
  make?: string; model?: string; year?: number; name?: string; email?: string; language?: 'en' | 'es';
  marketingConsent?: boolean; soldAt?: Date; odometer?: number; warrantyEnd?: Date; loanMonths?: number | null;
}

export async function sellCar(input: SellInput, label = 'Car sold'): Promise<{ vin: string; partyId: string; status: number }> {
  const make = input.make && CATALOG[input.make] ? input.make : pick(Object.keys(CATALOG));
  const model = input.model && CATALOG[make].includes(input.model) ? input.model : pick(CATALOG[make]);
  const soldAt = input.soldAt ?? new Date();
  const year = input.year ?? soldAt.getUTCFullYear();
  const roof = rooftopFor(make);
  const name = input.name?.trim() || personName();
  const c: Customer = {
    party_id: partyId(), name, email: input.email?.trim() || testEmail(name), phone: phone(), language: input.language ?? 'en',
    tz: roof.tz, rooftop_id: roof.id, marketing_consent: input.marketingConsent ?? true,
  };
  const v: Vehicle = {
    vin: newVin(), make, model, year, odometer: input.odometer ?? 12, odometer_at: soldAt.toISOString(), owner_party_id: c.party_id, rooftop_id: roof.id,
    sold_at: soldAt.toISOString(), warranty_end_date: dateOnly(input.warrantyEnd ?? addMonths(soldAt, 36)),
    loan_end_date: input.loanMonths === null ? null : dateOnly(addMonths(soldAt, input.loanMonths ?? 60)),
    insurance_renewal_date: dateOnly(addMonths(new Date(), 6)),
  };
  await query(`INSERT INTO customers (party_id, name, email, phone, language, tz, rooftop_id, marketing_consent, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    c.party_id, c.name, c.email, c.phone, c.language, c.tz, c.rooftop_id, c.marketing_consent, now());
  await query(`INSERT INTO vehicles (vin, make, model, year, odometer, odometer_at, owner_party_id, rooftop_id, sold_at, warranty_end_date, loan_end_date, insurance_renewal_date)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, v.vin, v.make, v.model, v.year, v.odometer, v.odometer_at, v.owner_party_id, v.rooftop_id, v.sold_at,
    v.warranty_end_date, v.loan_end_date, v.insurance_renewal_date);
  const res = await sendEvent('deal.funded', dealData(v, c), { label: `${label}: ${year} ${make} ${model} to ${name}`, occurredAt: v.sold_at });
  return { vin: v.vin, partyId: c.party_id, status: res.status };
}

const dealData = (v: Vehicle, c: Customer) => ({
  vin: v.vin, make: v.make, model: v.model, year: v.year, rooftop_id: v.rooftop_id, customer_party_id: c.party_id, customer: customerPayload(c),
  odometer: v.odometer, sold_at: v.sold_at, warranty_end_date: v.warranty_end_date, warranty_end_miles: 36000,
  loan_end_date: v.loan_end_date, insurance_renewal_date: v.insurance_renewal_date,
});

/** The car is sold again (trade-in or private sale): new owner on the same VIN. TekOrbit ends the old journey. */
export async function resell(vin: string, input: { name?: string; email?: string }): Promise<number> {
  const { v } = await getVehicle(vin);
  const name = input.name?.trim() || personName();
  const roof = rooftopFor(v.make);
  const c: Customer = { party_id: partyId(), name, email: input.email?.trim() || testEmail(name), phone: phone(), language: 'en', tz: roof.tz, rooftop_id: roof.id, marketing_consent: true };
  await query(`INSERT INTO customers (party_id, name, email, phone, language, tz, rooftop_id, marketing_consent, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    c.party_id, c.name, c.email, c.phone, c.language, c.tz, c.rooftop_id, true, now());
  await query(`UPDATE vehicles SET owner_party_id = ?, sold_at = ? WHERE vin = ?`, c.party_id, now(), vin);
  const res = await sendEvent('deal.funded', dealData({ ...v, owner_party_id: c.party_id, sold_at: now() }, c), { label: `Resold ${v.year} ${v.make} ${v.model} to ${name}` });
  return res.status;
}

export async function endOwnership(vin: string, reason: string): Promise<number> {
  const { v, c } = await getVehicle(vin);
  await query(`UPDATE vehicles SET status = 'ended' WHERE vin = ?`, vin);
  return (await sendEvent('ownership.ended', { vin, customer_party_id: c.party_id, reason }, { label: `Ownership ended (${reason}): ${v.year} ${v.make} ${v.model}` })).status;
}

/* ---------- vehicle and service ---------- */

export async function updateMileage(vin: string, odometer: number, at = new Date()): Promise<number> {
  const { v } = await getVehicle(vin);
  if (!Number.isFinite(odometer) || odometer < v.odometer) throw new ActionError(`odometer must be at least ${v.odometer}`);
  await query(`UPDATE vehicles SET odometer = ?, odometer_at = ? WHERE vin = ?`, Math.round(odometer), at.toISOString(), vin);
  return (await sendEvent('vehicle.updated', { vin, odometer: Math.round(odometer), odometer_at: at.toISOString() },
    { label: `Mileage ${Math.round(odometer).toLocaleString('en-US')} mi: ${v.year} ${v.make} ${v.model}`, occurredAt: at.toISOString() })).status;
}

export async function openRepairOrder(vin: string, complaint: string): Promise<string> {
  const { v, c } = await getVehicle(vin);
  const roId = `RO-${Math.floor(Date.now() / 1000).toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
  await query(`INSERT INTO repair_orders (ro_id, vin, party_id, rooftop_id, status, complaint, opened_at, odometer) VALUES (?,?,?,?, 'open', ?,?,?)`,
    roId, vin, c.party_id, v.rooftop_id, complaint.slice(0, 500), now(), v.odometer);
  return roId;
}

export interface CloseInput {
  odometer?: number; csat?: number; declined?: string[]; recallsCompleted?: string[]; closedAt?: Date;
  story?: { diagnosis: string; action: string; laborCode: string; override: boolean; aiPredicted?: string } | null;
}

export async function closeRepairOrder(roId: string, input: CloseInput): Promise<number> {
  const ro = await one<{ ro_id: string; vin: string; complaint: string; status: string }>('SELECT * FROM repair_orders WHERE ro_id = ?', roId);
  if (!ro || ro.status !== 'open') throw new ActionError('open repair order not found');
  const { v, c } = await getVehicle(ro.vin);
  const closedAt = input.closedAt ?? new Date();
  const odometer = Math.max(v.odometer, Math.round(input.odometer ?? v.odometer));
  const story = input.story && ro.complaint ? {
    customer_complaint: ro.complaint, technician_diagnosis: input.story.diagnosis, technician_action: input.story.action,
    override_occurred: input.story.override, labor_code: input.story.laborCode, ...(input.story.aiPredicted ? { ai_predicted_service: input.story.aiPredicted } : {}),
  } : null;
  await query(`UPDATE repair_orders SET status = 'closed', closed_at = ?, odometer = ?, csat = ?, declined = ?, story = ?, recalls_completed = ? WHERE ro_id = ?`,
    closedAt.toISOString(), odometer, input.csat ?? null, JSON.stringify(input.declined ?? []), story ? JSON.stringify(story) : null,
    JSON.stringify(input.recallsCompleted ?? []), roId);
  await query(`UPDATE vehicles SET odometer = ?, odometer_at = ? WHERE vin = ?`, odometer, closedAt.toISOString(), v.vin);
  return (await sendEvent('ro.closed', {
    ro_id: roId, vin: v.vin, make: v.make, model: v.model, year: v.year, rooftop_id: v.rooftop_id, customer_party_id: c.party_id, customer: customerPayload(c),
    odometer, closed_at: closedAt.toISOString(), csat: input.csat ?? null, declined: (input.declined ?? []).map((item) => ({ item })),
    recalls_completed: input.recallsCompleted ?? [], ...(story ? { technician_story: story } : {}),
  }, { label: `RO ${roId} closed: ${v.year} ${v.make} ${v.model}`, occurredAt: closedAt.toISOString() })).status;
}

/* ---------- recalls ---------- */

export async function issueRecall(input: { campaign: string; component: string; summary: string; remedy: string; vins: string[] }): Promise<number> {
  if (!/^[A-Z0-9-]{4,20}$/.test(input.campaign)) throw new ActionError('campaign must be 4-20 characters A-Z, 0-9 or -');
  if (!input.vins.length) throw new ActionError('pick at least one vehicle');
  await query(`INSERT INTO recalls (campaign, component, summary, remedy, vins, issued_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT (campaign) DO UPDATE SET vins = EXCLUDED.vins, issued_at = EXCLUDED.issued_at`,
    input.campaign, input.component, input.summary, input.remedy, JSON.stringify(input.vins), now());
  return (await sendEvent('recall.issued', input, { label: `Recall ${input.campaign} (${input.component}) for ${input.vins.length} vehicle(s)` })).status;
}

/* ---------- lifecycle presets (deck slide 8) ---------- */

export const PRESETS = [
  { id: 'delivery', title: 'Delivery day', month: 0, expect: 'Welcome + Digital Garage onboarding' },
  { id: 'first-service', title: 'First service due', month: 6, expect: 'Service-due reminder with one-tap booking' },
  { id: 'seasonal', title: 'Seasonal smart bundle', month: 18, expect: '20,000-mile service bundled with a seasonal add-on' },
  { id: 'brake-issue', title: 'Brake complaint and declined work', month: 26, expect: 'Technician story learned; declined-work follow-up' },
  { id: 'warranty', title: 'Warranty ending', month: 35, expect: 'Extended-warranty offer for advisor approval' },
  { id: 'trade-in', title: 'Best trade-in window', month: 34, expect: 'Trade-in appraisal offer for advisor approval' },
] as const;

export type PresetId = (typeof PRESETS)[number]['id'];

export async function runPreset(id: PresetId, who: { name?: string; email?: string; make?: string; model?: string }): Promise<{ vin: string; steps: number[] }> {
  const today = new Date();
  const steps: number[] = [];
  const ago = (months: number) => addMonths(today, -months);
  const base = { name: who.name, email: who.email, make: who.make ?? 'Toyota', model: who.model ?? 'Camry' };
  const label = PRESETS.find((p) => p.id === id)!.title;
  if (id === 'delivery') {
    const s = await sellCar({ ...base, year: today.getUTCFullYear() }, label);
    return { vin: s.vin, steps: [s.status] };
  }
  if (id === 'first-service') {
    const s = await sellCar({ ...base, soldAt: ago(6), year: today.getUTCFullYear() - 1 }, label);
    steps.push(s.status, await updateMileage(s.vin, 5_150));
    return { vin: s.vin, steps };
  }
  if (id === 'seasonal') {
    const s = await sellCar({ ...base, soldAt: ago(18), year: today.getUTCFullYear() - 2 }, label);
    const ro = await openRepairOrder(s.vin, 'Scheduled 10,000-mile service');
    steps.push(s.status, await closeRepairOrder(ro, { odometer: 10_050, csat: 5, closedAt: ago(10) }));
    steps.push(await updateMileage(s.vin, 19_850));
    return { vin: s.vin, steps };
  }
  if (id === 'brake-issue') {
    const s = await sellCar({ ...base, soldAt: ago(26), year: today.getUTCFullYear() - 3 }, label);
    const ro = await openRepairOrder(s.vin, 'Brakes squeal when stopping at low speed');
    steps.push(s.status, await closeRepairOrder(ro, {
      odometer: 26_400, csat: 4, closedAt: addDays(today, -4), declined: ['Rear brake pads (3 mm remaining)'],
      story: { diagnosis: 'Front pads worn to wear indicator; rear pads at 3 mm', action: 'Replaced front brake pads, resurfaced rotors', laborCode: 'BRK-FRT-PAD', override: false },
    }));
    return { vin: s.vin, steps };
  }
  if (id === 'warranty') {
    const sold = ago(35);
    const s = await sellCar({ ...base, soldAt: sold, year: today.getUTCFullYear() - 3, warrantyEnd: addDays(today, 25) }, label);
    steps.push(s.status, await updateMileage(s.vin, 33_200));
    return { vin: s.vin, steps };
  }
  // trade-in: about one month before the 36-month basic warranty lapses, at a normal driving rate.
  const s = await sellCar({ ...base, soldAt: ago(34), year: today.getUTCFullYear() - 3, warrantyEnd: addDays(addMonths(ago(34), 36), 10) }, label);
  steps.push(s.status, await updateMileage(s.vin, 30_900));
  return { vin: s.vin, steps };
}

/* ---------- security tester ---------- */

/** Sends a deliberately bad request so the demo can show TekOrbit rejecting it. */
export async function securityTest(kind: 'duplicate' | 'tampered' | 'stale'): Promise<{ first?: number; status: number; body: string }> {
  const sample = await one<Vehicle>(`SELECT * FROM vehicles WHERE status = 'active' ORDER BY sold_at DESC LIMIT 1`);
  if (!sample) throw new ActionError('sell a car first');
  const data = { vin: sample.vin, odometer: sample.odometer, odometer_at: sample.odometer_at };
  if (kind === 'duplicate') {
    const eventId = `dms-replay-${randomUUID()}`;
    const first = await sendEvent('vehicle.updated', data, { label: 'Security test: original', eventId });
    const again = await sendEvent('vehicle.updated', data, { label: 'Security test: same event replayed', eventId });
    return { first: first.status, status: again.status, body: again.body };
  }
  const mode: SendMode = kind;
  const r = await sendEvent('vehicle.updated', data, { label: kind === 'tampered' ? 'Security test: wrong signature' : 'Security test: 15-minute-old timestamp', mode });
  return { status: r.status, body: r.body };
}
