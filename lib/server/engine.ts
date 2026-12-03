/**
 * Journey & decision engine (HLD 01). Deterministic rules + weighted scoring. No ML training.
 * Flow: event -> ownership state -> candidate opportunities (rules) -> bundle -> policy gate
 *       -> draft + guardrails -> approval queue (or P1 immediate send with advisor case).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { all, get, run, tx, type Db } from './db.ts';
import { clock, daysBetween } from './clock.ts';
import { audit } from './audit.ts';
import { evaluatePolicy, sendPlan, type PolicyInput, type Tier } from './policy.ts';
import { checkDraft } from './ai.ts';
import { vehicleRoadmap, estimateMiles, equityPeak, fmtMiles, SCHEDULE_SOURCE_NOTE } from './knowledge.ts';
import { calculateChurnRisk, churnFeatures, WINBACK_VOUCHER } from './churn.ts';
import { recordTechnicianStory, validateTechnicianStory } from './feedback.ts';
import type { ModelProvider } from './providers.ts';
import { enqueueOutbound, latestConsents, nonSafetySends, recordConsent, type Channel, type ConsentPurpose } from './channel.ts';
import { kick, kickSoon, workersRunning } from './workers.ts';
import { revokeJourneyLinks } from './links.ts';
import type { RecallService } from './recall.ts';
import type { Config } from './config.ts';
import type { EventRow, RoClosedPayload } from './events.ts';

export interface Rules {
  service: { intervalDays: number; intervalMiles: number; dueWindowDays: number; avgTicket: number };
  warranty: { windowDays: number; avgTicket: number };
  insurance: { windowDays: number; avgTicket: number };
  loan: { windowDays: number; avgTicket: number };
  review: { minDays: number; maxDays: number; minCsat: number; avgTicket: number };
  accessory: { avgTicket: number };
  /** Types that may send without an advisor once earned (see AUTO_SEND_ALLOWED). */
  autoSendTypes: string[];
  /** Advisor approvals of a type needed before that type may auto-send. */
  autoSendMinManual: number;
  /** Dealer kill switch: false stops all auto-sending immediately. */
  autoSendEnabled: boolean;
}

/**
 * Earned autonomy: only routine, low-risk types can ever auto-send. Recalls, problems, declined-work follow-ups,
 * warranty, insurance, trade-in and win-back offers always need an advisor.
 */
export const AUTO_SEND_ALLOWED = ['D0_WELCOME', 'D1', 'D7'] as const;
/** Auto-sending of a type pauses when this many complaints or opt-outs follow its auto-sent messages in 30 days. */
export const AUTONOMY_DOWNGRADE_THRESHOLD = 3;

export const DEFAULT_RULES: Rules = {
  service: { intervalDays: 180, intervalMiles: 6000, dueWindowDays: 14, avgTicket: 320 },
  warranty: { windowDays: 30, avgTicket: 1800 },
  insurance: { windowDays: 60, avgTicket: 900 },
  loan: { windowDays: 90, avgTicket: 2500 },
  review: { minDays: 3, maxDays: 21, minCsat: 4, avgTicket: 0 },
  accessory: { avgTicket: 150 },
  autoSendTypes: ['D0_WELCOME', 'D1', 'D7'],
  autoSendMinManual: 20,
  autoSendEnabled: true,
};

/** Guardrails on dealer tuning (HLD 01 §4): bounded ranges; cap, P1 and consent are not configurable. */
export function validateRules(r: Rules): string[] {
  const errs: string[] = [];
  const range = (name: string, v: number, min: number, max: number) => {
    if (!(v >= min && v <= max)) errs.push(`${name} must be between ${min} and ${max}`);
  };
  range('service.intervalDays', r.service.intervalDays, 60, 365);
  range('service.intervalMiles', r.service.intervalMiles, 1000, 15000);
  range('service.dueWindowDays', r.service.dueWindowDays, 1, 30);
  range('review.minCsat', r.review.minCsat, 1, 5);
  if (r.autoSendTypes.some((t) => !(AUTO_SEND_ALLOWED as readonly string[]).includes(t))) errs.push(`autoSendTypes may only contain ${AUTO_SEND_ALLOWED.join(', ')} (safety, money and relationship messages always need an advisor)`);
  return errs;
}

export async function loadRules(db: Db, tenantId: string): Promise<{ id: string; version: number; rules: Rules }> {
  const row = await get<{ id: string; version: number; body: string }>(db,
    `SELECT id, version, body FROM rule_versions WHERE tenant_id = ? AND status = 'published' ORDER BY version DESC LIMIT 1`, tenantId);
  if (!row) return { id: 'defaults', version: 0, rules: DEFAULT_RULES };
  return { id: row.id, version: row.version, rules: { ...DEFAULT_RULES, ...JSON.parse(row.body) } };
}

/** ai: the Gemini model provider, or null when AI_PROVIDER=off. Never called inside handleEvent (sync tx). */
export interface Ctx { db: Db; cfg: Config; recall: RecallService; channel: Channel; ai?: ModelProvider | null }

type OwnRow = {
  id: string; tenant_id: string; rooftop_id: string; vin: string; customer_id: string; state: string; started_at: string;
  snooze_until: string | null; unanswered_count: number; last_service_at: string | null; last_service_odometer: number | null;
  last_ro_csat: number | null; last_declined: string;
};
type VehRow = { vin: string; make: string; model: string; year: number; odometer: number | null; odometer_at: string | null;
  warranty_end_date: string | null; warranty_end_miles: number | null; loan_end_date: string | null; insurance_renewal_date: string | null; annual_miles: number };
type CustRow = { id: string; full_name: string; language: string; tz: string; phone: string | null };
type RoofRow = { id: string; name: string; tz: string; phone: string };

interface Candidate {
  type: string; need: string; tier: Tier; score: number; purpose: string; dedupeKey: string;
  dueAt: Date | null; expiresAt: Date | null; reason: string; facts: Record<string, string | number>; ruleId: string;
}

const hmac = (cfg: Config, s: string) => createHmac('sha256', cfg.hmacSecret).update(s).digest('hex');
export const phoneHash = (cfg: Config, phone: string) => hmac(cfg, normPhone(phone));
export const normPhone = (p: string) => '+' + p.replace(/\D/g, '');
const iso = (d: Date) => d.toISOString();
const dateOnly = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

/* ---------- entity upserts ---------- */

export async function upsertCustomer(ctx: Ctx, tenantId: string, rooftopId: string, partyId: string, c: { name: string; phone?: string; email?: string; language?: string; tz?: string }): Promise<string> {
  c = { ...c, language: 'en' }; // the demo is English-only
  const existing = await get<{ id: string }>(ctx.db, 'SELECT id FROM customers WHERE tenant_id = ? AND party_id = ?', tenantId, partyId);
  const phone = c.phone ? normPhone(c.phone) : null;
  if (existing) {
    await run(ctx.db, `UPDATE customers SET full_name = ?, phone = COALESCE(?, phone), phone_hash = COALESCE(?, phone_hash), email = COALESCE(?, email), language = COALESCE(?, language), tz = COALESCE(?, tz) WHERE id = ?`,
      c.name, phone, phone ? phoneHash(ctx.cfg, phone) : null, c.email ?? null, c.language ?? null, c.tz ?? null, existing.id);
    return existing.id;
  }
  const id = randomUUID();
  const rooftop = await get<RoofRow>(ctx.db, 'SELECT * FROM rooftops WHERE id = ?', rooftopId);
  await run(ctx.db, `INSERT INTO customers (id, tenant_id, rooftop_id, party_id, full_name, phone, email, language, tz, phone_hash, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, tenantId, rooftopId, partyId, c.name, phone, c.email ?? null, c.language ?? 'en',
    c.tz ?? rooftop?.tz ?? 'UTC', phone ? phoneHash(ctx.cfg, phone) : null, clock.iso());
  return id;
}

/**
 * Mileage velocity: miles per year measured from two odometer readings at least 14 days apart, smoothed 70/30 with the
 * previous rate and clamped to a plausible range. Returns null when the readings cannot give a rate.
 */
export function mileageVelocity(prev: { odometer: number | null; odometer_at: string | null; annual_miles: number }, odometer: number, at: string): number | null {
  if (prev.odometer == null || !prev.odometer_at) return null;
  const days = (new Date(at).getTime() - new Date(prev.odometer_at).getTime()) / 86_400_000;
  if (days < 14 || odometer < prev.odometer) return null;
  const measured = ((odometer - prev.odometer) / days) * 365;
  return Math.round(Math.min(40_000, Math.max(2_000, 0.7 * measured + 0.3 * prev.annual_miles)));
}

export async function upsertVehicle(ctx: Ctx, tenantId: string, v: Partial<VehRow> & { vin: string }): Promise<void> {
  const cur = await get<VehRow>(ctx.db, 'SELECT * FROM vehicles WHERE vin = ?', v.vin);
  if (cur) {
    // Only a newer reading moves the odometer (events can arrive out of order); it also updates the driving rate.
    const newer = v.odometer != null && v.odometer_at != null && (!cur.odometer_at || v.odometer_at > cur.odometer_at);
    const rate = newer ? mileageVelocity(cur, v.odometer!, v.odometer_at!) : null;
    await run(ctx.db, `UPDATE vehicles SET odometer = ?, odometer_at = ?, annual_miles = ?,
      warranty_end_date = COALESCE(?, warranty_end_date), warranty_end_miles = COALESCE(?, warranty_end_miles),
      loan_end_date = COALESCE(?, loan_end_date), insurance_renewal_date = COALESCE(?, insurance_renewal_date) WHERE vin = ?`,
      newer ? v.odometer! : cur.odometer, newer ? v.odometer_at! : cur.odometer_at, rate ?? cur.annual_miles,
      v.warranty_end_date ?? null, v.warranty_end_miles ?? null, v.loan_end_date ?? null, v.insurance_renewal_date ?? null, v.vin);
    return;
  }
  await run(ctx.db, `INSERT INTO vehicles (vin, tenant_id, make, model, year, odometer, odometer_at, warranty_end_date, warranty_end_miles, loan_end_date, insurance_renewal_date, annual_miles)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, v.vin, tenantId, v.make ?? 'Unknown', v.model ?? 'Unknown', v.year ?? 0,
    v.odometer ?? null, v.odometer_at ?? null, v.warranty_end_date ?? null, v.warranty_end_miles ?? null,
    v.loan_end_date ?? null, v.insurance_renewal_date ?? null, 12000);
}

/**
 * Consent captured by the DMS at the point of sale (`customer.consents` on deal.funded). Service consent also covers
 * safety notices. Recorded only when it differs from the customer's latest consent, so replays add nothing.
 */
async function recordSaleConsents(ctx: Ctx, tenantId: string, customerId: string, c: unknown): Promise<void> {
  if (!c || typeof c !== 'object') return;
  const given = c as { service?: unknown; marketing?: unknown };
  const latest = await latestConsents(ctx.db, tenantId, customerId);
  const want: Array<[ConsentPurpose, unknown]> = [['service', given.service], ['safety_recall', given.service], ['marketing', given.marketing]];
  for (const [purpose, v] of want) {
    if (typeof v !== 'boolean') continue;
    const type = v ? 'granted' : 'revoked';
    if (latest[purpose] !== type) await recordConsent(ctx.db, tenantId, customerId, purpose, type, 'dms_sale');
  }
}

/** How long the planner waits after an event so a burst of events about the same car is planned once. */
export const PLAN_DEBOUNCE_MS = 3000;

/**
 * Plans an ownership after an event. With the workers running, the ownership is marked due and the evaluate worker
 * runs once after PLAN_DEBOUNCE_MS, so a DMS sending a car's history in a burst (sale, then service, then today's
 * mileage) is planned on the complete picture, never on a half-delivered one. Without workers (CLI, eval, tests)
 * the ownership is planned immediately.
 */
async function planSoon(ctx: Ctx, ownershipId: string): Promise<void> {
  if (!workersRunning()) return evaluateOwnership(ctx, ownershipId);
  await run(ctx.db, 'UPDATE ownerships SET next_check_at = ? WHERE id = ?', clock.iso(), ownershipId);
  kickSoon('evaluate', PLAN_DEBOUNCE_MS);
}

/**
 * Ends a journey (car sold, traded in, or ownership ended in the DMS) and protects the previous owner's privacy:
 * every capability link for the journey is revoked, so their Digital Garage stops showing the car (whose mileage and
 * recalls now belong to the new owner), and drafts still waiting for approval are withdrawn.
 */
export async function endOwnership(ctx: Ctx, ownershipId: string, state: 'sold' | 'closed', reason: string, actor: string): Promise<void> {
  const own = await get<{ tenant_id: string }>(ctx.db, 'SELECT tenant_id FROM ownerships WHERE id = ?', ownershipId);
  if (!own) return;
  const now = clock.iso();
  await run(ctx.db, `UPDATE ownerships SET state = ?, ended_at = ?, end_reason = ?, next_check_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?`,
    state, now, reason, now, ownershipId);
  const withdrawn = await run(ctx.db, `UPDATE opportunities SET status = 'expired', suppressed_by = ?, updated_at = ? WHERE ownership_id = ? AND status IN ('candidate','pending_approval')`,
    `ownership: ${state} (${reason})`, now, ownershipId);
  const links = await revokeJourneyLinks(ctx.db, own.tenant_id, ownershipId, actor);
  await audit(ctx.db, own.tenant_id, actor, `ownership.${state}`, ownershipId, { reason, withdrawnDrafts: withdrawn, revokedLinks: links });
}

/** One open ownership per VIN. A different customer on the same VIN flags the old record, never silently overwrites. */
export async function ensureOwnership(ctx: Ctx, tenantId: string, rooftopId: string, vin: string, customerId: string, startedAt: string, mode: 'deal' | 'ro'): Promise<string> {
  const open = await get<OwnRow>(ctx.db, `SELECT * FROM ownerships WHERE vin = ? AND state IN ('active','snoozed','dormant','possibly_sold')`, vin);
  if (open && open.customer_id === customerId) return open.id;
  let state: 'active' | 'possibly_sold' = 'active';
  if (open) {
    if (mode === 'deal') {
      await endOwnership(ctx, open.id, 'sold', 'deal_funded_new_owner', 'system:engine');
    } else {
      await run(ctx.db, `UPDATE ownerships SET state = 'possibly_sold', updated_at = ?, version = version + 1 WHERE id = ?`, clock.iso(), open.id);
      state = 'possibly_sold';
      await caseFor(ctx, tenantId, rooftopId, open.id, customerId, 'callback', 'P2', `VIN ${vin} seen on a repair order for a different customer. Confirm the sale before contacting.`);
    }
  }
  const id = randomUUID();
  await run(ctx.db, `INSERT INTO ownerships (id, tenant_id, rooftop_id, vin, customer_id, state, started_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
    id, tenantId, rooftopId, vin, customerId, state, startedAt, clock.iso());
  return id;
}

export async function caseFor(ctx: Ctx, tenantId: string, rooftopId: string, ownershipId: string | null, customerId: string, kind: 'safety' | 'problem' | 'callback' | 'question', priority: string, summary: string, body = ''): Promise<string> {
  const id = randomUUID();
  await run(ctx.db, `INSERT INTO cases (id, tenant_id, rooftop_id, ownership_id, customer_id, kind, priority, status, summary, body, created_at)
    VALUES (?,?,?,?,?,?,?, 'open', ?, ?, ?)`, id, tenantId, rooftopId, ownershipId, customerId, kind, priority, summary, body, clock.iso());
  await audit(ctx.db, tenantId, 'system:engine', 'case.opened', id, { kind, priority });
  return id;
}

/* ---------- event handling (called from the pump, one transaction per event) ---------- */

export async function handleEvent(ctx: Ctx, ev: EventRow): Promise<void> {
  const p = JSON.parse(ev.payload) as Record<string, any>;
  const tenantId = ev.tenant_id;
  const rooftopId = p.rooftop_id
    ? (await get<{ id: string }>(ctx.db, 'SELECT id FROM rooftops WHERE id = ? AND tenant_id = ?', String(p.rooftop_id), tenantId))?.id
    : (await get<{ id: string }>(ctx.db, 'SELECT id FROM rooftops WHERE tenant_id = ? ORDER BY id LIMIT 1', tenantId))?.id;
  if (!rooftopId) throw new Error(`unknown rooftop ${p.rooftop_id ?? '(none)'} for tenant ${tenantId}`);
  switch (ev.type) {
    case 'deal.funded': {
      await upsertVehicle(ctx, tenantId, { vin: p.vin, make: p.make, model: p.model, year: p.year, odometer: p.odometer, odometer_at: p.sold_at, warranty_end_date: p.warranty_end_date, warranty_end_miles: p.warranty_end_miles, loan_end_date: p.loan_end_date, insurance_renewal_date: p.insurance_renewal_date });
      // Loan and insurance belong to the deal, not the car: a resale replaces the previous owner's dates (even with none).
      await run(ctx.db, 'UPDATE vehicles SET loan_end_date = ?, insurance_renewal_date = ? WHERE vin = ?', p.loan_end_date ?? null, p.insurance_renewal_date ?? null, p.vin);
      const customerId = await upsertCustomer(ctx, tenantId, rooftopId, p.customer_party_id, p.customer);
      await recordSaleConsents(ctx, tenantId, customerId, p.customer?.consents);
      const ownId = await ensureOwnership(ctx, tenantId, rooftopId, p.vin, customerId, p.sold_at, 'deal');
      await run(ctx.db, `UPDATE ownerships SET state = 'active', updated_at = ? WHERE id = ? AND state = 'possibly_sold'`, clock.iso(), ownId);
      await planSoon(ctx, ownId);
      return;
    }
    case 'ro.closed': {
      const ro = p as RoClosedPayload;
      const customerId = await upsertCustomer(ctx, tenantId, rooftopId, ro.customer_party_id, ro.customer ?? { name: 'Customer' });
      await upsertVehicle(ctx, tenantId, { vin: ro.vin, make: ro.make, model: ro.model, year: ro.year, odometer: ro.odometer, odometer_at: ro.closed_at });
      const ownId = await ensureOwnership(ctx, tenantId, rooftopId, ro.vin, customerId, ro.closed_at, 'ro');
      const declined = JSON.stringify((ro.declined ?? []).map((d) => d.item).slice(0, 5));
      await run(ctx.db, `UPDATE ownerships SET last_service_at = ?, last_service_odometer = ?, last_ro_csat = ?, last_declined = ?,
        updated_at = ?, version = version + 1 WHERE id = ?`,
        ro.closed_at, ro.odometer ?? null, ro.csat ?? null, declined, clock.iso(), ownId);
      const roId = String(ro.ro_id ?? ev.source_event_id);
      if (ro.recalls_completed?.length) await ctx.recall.closeRecalls(tenantId, ro.vin, ro.recalls_completed.map(String));
      await run(ctx.db, `INSERT INTO ro_history (id, tenant_id, rooftop_id, ownership_id, vin, ro_id, closed_at, odometer, csat, declined, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, randomUUID(), tenantId, rooftopId, ownId, ro.vin, roId, ro.closed_at, ro.odometer ?? null, ro.csat ?? null, declined, clock.iso());
      // Closed loop (spec Phase 2): persist the technician story atomically with the RO; embedding happens async.
      if (ro.technician_story !== undefined && ro.technician_story !== null) {
        const story = validateTechnicianStory(ro.technician_story);
        if (typeof story === 'string') {
          // A malformed story must not dead-letter the RO itself: record the rejection and continue.
          await audit(ctx.db, tenantId, 'system:closed_loop', 'technician_story.rejected', roId, { error: story });
        } else {
          const veh = await get<{ make: string; model: string }>(ctx.db, 'SELECT make, model FROM vehicles WHERE vin = ?', ro.vin);
          await recordTechnicianStory(ctx.db, { tenantId, rooftopId, roId, vin: ro.vin, make: veh?.make ?? ro.make ?? 'Unknown', model: veh?.model ?? ro.model ?? 'Unknown', closedAt: ro.closed_at }, story);
        }
      }
      await planSoon(ctx, ownId);
      return;
    }
    case 'vehicle.updated': {
      await upsertVehicle(ctx, tenantId, { vin: p.vin, odometer: p.odometer, odometer_at: p.odometer_at, warranty_end_date: p.warranty_end_date, warranty_end_miles: p.warranty_end_miles, loan_end_date: p.loan_end_date, insurance_renewal_date: p.insurance_renewal_date });
      for (const o of await all<{ id: string }>(ctx.db, `SELECT id FROM ownerships WHERE vin = ? AND state IN ('active','snoozed','dormant')`, p.vin)) await planSoon(ctx, o.id);
      return;
    }
    case 'recall.issued': {
      // The DMS / manufacturer names the exact VINs affected: these are confirmed (P1) findings.
      const item = { campaign: String(p.campaign ?? ''), component: String(p.component ?? ''), summary: String(p.summary ?? ''), remedy: String(p.remedy ?? '') };
      if (!item.campaign || !Array.isArray(p.vins)) throw new Error('recall.issued requires campaign and vins[]');
      const vins = (p.vins as unknown[]).map(String).slice(0, 10_000);
      for (const o of await all<{ id: string; vin: string }>(ctx.db,
        `SELECT id, vin FROM ownerships WHERE tenant_id = ? AND vin = ANY(?) AND state IN ('active','snoozed','dormant','possibly_sold')`, tenantId, vins)) {
        await ctx.recall.record(tenantId, o.vin, item, 'vin', 'dms');
        await planSoon(ctx, o.id);
      }
      await audit(ctx.db, tenantId, 'system:recalls', 'recall.issued', item.campaign, { vins: vins.length });
      return;
    }
    case 'ownership.ended': {
      for (const o of await all<{ id: string }>(ctx.db, `SELECT id FROM ownerships WHERE vin = ? AND state IN ('active','snoozed','dormant','possibly_sold')`, p.vin)) {
        await endOwnership(ctx, o.id, 'closed', String(p.reason ?? 'ownership_ended'), 'system:engine');
      }
      return;
    }
    default:
      throw new Error(`unknown event type ${ev.type}`);
  }
}

/* ---------- candidate generation (rules) ---------- */

export function estimateOdometer(v: VehRow, now: Date): { miles: number | null; confidence: number } {
  return estimateMiles(v.odometer, v.odometer_at, v.annual_miles, now);
}

export function generateCandidates(own: OwnRow, veh: VehRow, rules: Rules, now: Date, recall: Array<{ campaign: string; component: string; summary: string; confirmation?: 'model' | 'vin' }>, rooftopName: string): Candidate[] {
  const out: Candidate[] = [];
  const base = { ruleId: 'rules@1' };
  const est = estimateOdometer(veh, now);
  const facts = (extra: Record<string, string | number>) => ({ vehicle: `${veh.year} ${veh.make} ${veh.model}`, dealer: rooftopName, ...extra });

  // Recall: safety purpose, never bundled. Confirmed for this VIN by the DMS -> P1, sent immediately with an advisor case.
  // Listed by NHTSA for the model only -> P2, an advisor checks whether this car is affected before the notice goes out.
  for (const r of recall) {
    const confirmed = (r.confirmation ?? 'vin') === 'vin';
    out.push({ ...base, type: 'D2_RECALL', need: 'C_SAFETY_RECALL', tier: confirmed ? 'P1' : 'P2', score: 1e6, purpose: 'safety_recall',
      dedupeKey: `recall:${r.campaign}`, dueAt: now, expiresAt: null,
      reason: confirmed ? `Open recall ${r.campaign} confirmed for this VIN (${r.component}).`
        : `NHTSA lists recall ${r.campaign} (${r.component}) for the ${veh.year} ${veh.make} ${veh.model}; confirm this VIN is affected before sending.`,
      facts: facts({ campaign: r.campaign, component: r.component, confirmation: confirmed ? 'vin' : 'model' }) });
  }

  // Service due. Primary: the vehicle's OEM maintenance milestone (knowledge.ts). Fallback: dealer time/mileage interval.
  const lastSvc = own.last_service_at ? new Date(own.last_service_at) : new Date(own.started_at);
  const roadmap = vehicleRoadmap({ make: veh.make, model: veh.model, deliveredAt: own.started_at, estimatedMiles: est.miles,
    lastServiceOdometer: own.last_service_odometer, lastServiceAt: own.last_service_at, now });
  const ms = roadmap.next && (roadmap.next.status === 'due' || roadmap.next.status === 'overdue') ? roadmap.next : null;
  let svcKey: string | null = null;
  let svcConf = 0.9;
  let milestoneFacts: Record<string, string | number> = {};
  if (ms) {
    const m = ms.milestone;
    svcConf = est.miles != null ? Math.max(0.6, est.confidence) : 0.6;
    svcKey = `D1:${m.mileage}`;
    milestoneFacts = {
      milestone: m.title, mileage: fmtMiles(m.mileage), services: m.requiredServices.join(', '), parts: m.parts.join(', '),
      estCost: `$${m.estCost}`, criticality: m.criticality, dueBy: ms.dueBy, milestoneStatus: ms.status, scheduleSource: roadmap.source,
    };
    const when = ms.dueInMiles == null ? `calendar interval (${m.intervalMonths} months) reached`
      : ms.dueInMiles >= 0 ? `estimated ${fmtMiles(ms.dueInMiles)} miles before the milestone` : `estimated ${fmtMiles(-ms.dueInMiles)} miles past the milestone`;
    out.push({ ...base, type: 'D1', need: 'C1_SERVICE_DUE', tier: 'P3', score: m.estCost * svcConf, purpose: 'service',
      dedupeKey: svcKey, dueAt: now, expiresAt: addDays(now, 21),
      reason: `${roadmap.source === 'oem' ? 'OEM' : 'Generic'} ${m.title} ${ms.status}: ${when}. ${SCHEDULE_SOURCE_NOTE}`,
      facts: facts(milestoneFacts) });
  } else {
    const dueByTime = addDays(lastSvc, rules.service.intervalDays);
    const lastOdo = own.last_service_odometer ?? veh.odometer;
    const dueByMiles = lastOdo != null ? lastOdo + rules.service.intervalMiles : null;
    const timeDue = daysBetween(now, dueByTime) <= rules.service.dueWindowDays;
    const milesDue = dueByMiles != null && est.miles != null && est.miles >= dueByMiles - 500;
    if (timeDue || milesDue) {
      svcConf = milesDue && !timeDue ? est.confidence : 0.9;
      svcKey = `D1:${dateOnly(dueByTime).slice(0, 7)}`;
      out.push({ ...base, type: 'D1', need: 'C1_SERVICE_DUE', tier: 'P3', score: rules.service.avgTicket * svcConf, purpose: 'service',
        dedupeKey: svcKey, dueAt: dueByTime < now ? now : dueByTime, expiresAt: addDays(now, 14),
        reason: timeDue ? `Last service ${dateOnly(lastSvc)}; ${rules.service.intervalDays}-day interval reached.` : `Estimated mileage ${est.miles} (confidence ${est.confidence}) passed the service interval.`,
        facts: facts({ dueDate: dateOnly(dueByTime), lastService: dateOnly(lastSvc) }) });
    }
  }
  // Welcome & onboarding (month 0): the first message of a new journey, pointing to the Digital Garage.
  if (daysBetween(new Date(own.started_at), now) <= 30 && daysBetween(new Date(own.started_at), now) >= 0) {
    const first = roadmap.items.find((i) => i.status === 'upcoming' || i.status === 'due') ?? null;
    out.push({ ...base, type: 'D0_WELCOME', need: 'C0_ONBOARDING', tier: 'P3', score: 500, purpose: 'service',
      dedupeKey: `D0:${own.id}`, dueAt: now, expiresAt: addDays(new Date(own.started_at), 30),
      reason: 'New ownership: welcome and Digital Garage onboarding.',
      facts: facts(first ? { firstService: first.milestone.title } : {}) });
  }

  if (svcKey) {
    // Seasonal add-on (D8): offered only alongside a service visit, never on its own.
    const season = seasonFor(now);
    if (season) {
      out.push({ ...base, type: 'D8_SEASONAL', need: 'C8_SEASONAL', tier: 'P4', score: 60 * svcConf, purpose: 'marketing:seasonal',
        dedupeKey: `D8:${svcKey}:${season.key}`, dueAt: null, expiresAt: addDays(now, 14), reason: `${season.label} add-on for the scheduled service.`,
        facts: facts({ season: season.label, seasonItems: season.items }) });
    }
    // Accessories (D3) exist only as a secondary attached to this service item (see bundle()).
    out.push({ ...base, type: 'D3', need: 'C3_ACCESSORY', tier: 'P4', score: rules.accessory.avgTicket * svcConf, purpose: 'marketing:accessories',
      dedupeKey: `D3:${svcKey}`, dueAt: null, expiresAt: addDays(now, 14), reason: 'Accessory option for the scheduled service.', facts: facts({}) });
  }

  // Churn win-back (spec Phase 3): HIGH churn tier -> incentive offer. Marketing purpose, so the full TCPA gate
  // (marketing consent, quiet hours, frequency cap) applies. Never auto-sent (validateRules rejects it).
  const risk = calculateChurnRisk(churnFeatures({ ...own, ...veh, estimated_miles: est.miles }, rules.service.intervalDays, now));
  if (risk.tier === 'HIGH') {
    out.push({ ...base, type: 'D1_WINBACK', need: 'C1_SERVICE_WINBACK', tier: 'P3', score: risk.score * (rules.service.avgTicket + (ms ? ms.milestone.estCost : 0)),
      purpose: 'marketing:winback', dedupeKey: `WB:${dateOnly(lastSvc)}`, dueAt: now, expiresAt: addDays(now, 30),
      reason: `Churn risk ${risk.score} (HIGH): ${risk.drivers.join('; ')}.`,
      facts: facts({ voucher: WINBACK_VOUCHER.label, churnScore: risk.score, drivers: risk.drivers.join('; '), ...milestoneFacts }) });
  }

  // Declined repair follow-up from the last RO (P3).
  const declined = JSON.parse(own.last_declined || '[]') as string[];
  if (declined.length) {
    out.push({ ...base, type: 'D2_FOLLOWUP', need: 'C2_REPAIR', tier: 'P3', score: 200, purpose: 'service',
      dedupeKey: `D2F:${own.last_service_at ?? ''}`, dueAt: now, expiresAt: addDays(now, 60), reason: `Declined on last visit: ${declined.join(', ')}.`,
      facts: facts({ items: declined.join(', ') }) });
  }

  // Warranty, insurance, loan maturity windows (P4, marketing).
  const window = (d: string | null, days: number) => d != null && daysBetween(now, new Date(d)) >= 0 && daysBetween(now, new Date(d)) <= days;
  if (window(veh.warranty_end_date, rules.warranty.windowDays)) {
    out.push({ ...base, type: 'D4', need: 'C4_WARRANTY_ENDING', tier: 'P4', score: rules.warranty.avgTicket * 0.3, purpose: 'marketing:warranty',
      dedupeKey: `D4:${dateOnly(veh.warranty_end_date!)}`, dueAt: new Date(veh.warranty_end_date!), expiresAt: null,
      reason: `Factory warranty ends ${dateOnly(veh.warranty_end_date!)}.`, facts: facts({ warrantyEnd: dateOnly(veh.warranty_end_date!) }) });
  }
  if (window(veh.insurance_renewal_date, rules.insurance.windowDays)) {
    out.push({ ...base, type: 'D5', need: 'C5_INSURANCE_RENEWAL', tier: 'P4', score: rules.insurance.avgTicket * 0.2, purpose: 'marketing:insurance',
      dedupeKey: `D5:${dateOnly(veh.insurance_renewal_date!)}`, dueAt: new Date(veh.insurance_renewal_date!), expiresAt: null,
      reason: `Insurance renewal ${dateOnly(veh.insurance_renewal_date!)}.`, facts: facts({ insuranceDate: dateOnly(veh.insurance_renewal_date!) }) });
  }
  if (window(veh.loan_end_date, rules.loan.windowDays)) {
    out.push({ ...base, type: 'D6', need: 'C6_LOAN_ENDING', tier: 'P4', score: rules.loan.avgTicket * 0.1, purpose: 'marketing:trade_in',
      dedupeKey: `D6:${dateOnly(veh.loan_end_date!)}`, dueAt: new Date(veh.loan_end_date!), expiresAt: null,
      reason: `Loan matures ${dateOnly(veh.loan_end_date!)}.`, facts: facts({ loanEnd: dateOnly(veh.loan_end_date!) }) });
  }

  // Positive-equity trade-in window: the month before the basic warranty lapses at this driver's mileage rate, when
  // resale value is typically highest (heuristic; no market-value feed). Advisor-approved, never automatic.
  const peak = equityPeak(own.started_at, veh.annual_miles, veh.warranty_end_date, now);
  if (!peak.passed && daysBetween(now, new Date(peak.date)) <= 60) {
    out.push({ ...base, type: 'D6_EQUITY', need: 'C6_EQUITY_WINDOW', tier: 'P4', score: rules.loan.avgTicket * 0.15, purpose: 'marketing:trade_in',
      dedupeKey: `D6E:${peak.date.slice(0, 7)}`, dueAt: new Date(peak.date), expiresAt: addDays(new Date(peak.date), 30),
      reason: `Estimated best trade-in window ${peak.date} (${peak.basis}).`, facts: facts({ equityDate: peak.date }) });
  }

  // Review request: only after a good-experience signal (P5).
  if (own.last_ro_csat != null && own.last_ro_csat >= rules.review.minCsat && own.last_service_at) {
    const d = daysBetween(new Date(own.last_service_at), now);
    if (d >= rules.review.minDays && d <= rules.review.maxDays) {
      out.push({ ...base, type: 'D7', need: 'C7_REVIEW', tier: 'P5', score: 1, purpose: 'marketing:review', dedupeKey: `D7:${own.last_service_at.slice(0, 10)}`,
        dueAt: null, expiresAt: addDays(now, 21), reason: `Positive RO feedback (CSAT ${own.last_ro_csat}).`, facts: facts({}) });
    }
  }
  return out;
}

const SECONDARY_ALLOWED = new Set(['D3', 'D4', 'D5', 'D8_SEASONAL']);

/** Seasonal add-ons offered with a service visit: winter prep in Oct-Dec, spring refresh in Mar-Apr. */
export function seasonFor(now: Date): { key: string; label: string; items: string } | null {
  const m = now.getUTCMonth();
  if (m >= 9 && m <= 11) return { key: `winter-${now.getUTCFullYear()}`, label: 'Winter prep', items: 'new wiper blades and a battery test' };
  if (m === 2 || m === 3) return { key: `spring-${now.getUTCFullYear()}`, label: 'Spring refresh', items: 'new wiper blades and an alignment check' };
  return null;
}
const sortKey = (c: Candidate) => [Number(c.tier.slice(1)), c.dueAt ? c.dueAt.getTime() : Infinity, -c.score] as const;

/**
 * Bundle rule (HLD 01 §3): one primary + up to two secondaries, service-led only.
 * D3 accessories never stand alone. Recall and problem messages are never bundled.
 */
export function bundle(cands: Candidate[], now: Date): Array<{ primary: Candidate; secondaries: Candidate[] }> {
  const groups: Array<{ primary: Candidate; secondaries: Candidate[] }> = cands.filter((c) => c.tier === 'P1').map((c) => ({ primary: c, secondaries: [] }));
  const used = new Set<Candidate>();
  const service = cands.filter((c) => c.type === 'D1' || c.type === 'D2_FOLLOWUP').sort((a, b) => cmp(sortKey(a), sortKey(b)));
  for (const s of service) {
    const sec: Candidate[] = [];
    if (s.type === 'D1') {
      for (const t of ['D4', 'D5', 'D8_SEASONAL', 'D3']) {
        const c = cands.find((x) => x.type === t && !used.has(x));
        if (!c || sec.length >= 2 || !SECONDARY_ALLOWED.has(t)) continue;
        if ((t === 'D4' || t === 'D5') && daysBetween(now, c.dueAt ?? now) > 60) continue;
        sec.push(c);
        used.add(c);
      }
    }
    used.add(s);
    groups.push({ primary: s, secondaries: sec });
  }
  // Remaining candidates stand alone, one message each. Accessory and seasonal add-ons never stand alone.
  for (const c of cands) {
    if (c.tier === 'P1' || used.has(c) || c.type === 'D3' || c.type === 'D8_SEASONAL') continue;
    groups.push({ primary: c, secondaries: [] });
  }
  return groups.sort((a, b) => cmp(sortKey(a.primary), sortKey(b.primary)));
}

function cmp(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/* ---------- drafting (templates with facts; numbers only from facts) ---------- */

const SAFETY_TEMPLATE = (f: Record<string, string | number>) =>
  `Safety notice from ${f.dealer}: a recall (${f.campaign}, ${f.component}) may apply to your ${f.vehicle}. The dealer will repair this at no charge. Book the repair in your Digital Garage. If you notice stalling, warning lights, or any unusual behavior, do not drive the vehicle and reply in your Digital Garage so an advisor can arrange next steps.`;

export function draft(c: Candidate, secondaries: Candidate[], lang: 'en' | 'es' | string, first: string, rooftopPhone: string): string {
  const es = lang === 'es';
  if (c.purpose === 'safety_recall') return SAFETY_TEMPLATE({ ...c.facts, phone: rooftopPhone });
  const lines: string[] = [];
  // Drafts quote only facts, so checkDraft can verify every number. Routine reminders carry no price (a price means
  // an advisor approves); the estimate is shown in the Digital Garage instead.
  if (c.type === 'D1' && c.facts.milestone) lines.push(es
    ? `Hola ${first}, su ${c.facts.vehicle} esta listo para su ${c.facts.milestone}: ${c.facts.services}. Vea el estimado y reserve su cita en su Garaje Digital.`
    : `Hi ${first}, your ${c.facts.vehicle} is due for its ${c.facts.milestone}: ${c.facts.services}. See the estimate and book a time in your Digital Garage.`);
  else if (c.type === 'D1_WINBACK') {
    const due = c.facts.milestone ? (es ? ` Ya le corresponde su ${c.facts.milestone}.` : ` Your ${c.facts.milestone} is coming due.`) : '';
    lines.push(es
      ? `Hola ${first}, lo extranamos en ${c.facts.dealer}. Como agradecimiento, tiene un ${c.facts.voucher} para su ${c.facts.vehicle} en su proxima visita.${due} Reserve su cita en su Garaje Digital.`
      : `Hi ${first}, we miss seeing you at ${c.facts.dealer}. As a thank-you, here is a ${c.facts.voucher} for your ${c.facts.vehicle} at your next visit.${due} Book a time in your Digital Garage.`);
  }
  else if (c.type === 'D1') lines.push(es ? `Hola ${first}, su ${c.facts.vehicle} necesita servicio (${c.facts.dueDate}). Reserve su cita en su Garaje Digital.` : `Hi ${first}, your ${c.facts.vehicle} is due for service (${c.facts.dueDate}). Book a time in your Digital Garage.`);
  else if (c.type === 'D2_FOLLOWUP') lines.push(es ? `Hola ${first}, en su ultima visita quedo pendiente: ${c.facts.items}. Reserve una cita para revisarlo.` : `Hi ${first}, at your last visit we noted this still needs attention: ${c.facts.items}. Book a time and we will take a look.`);
  else if (c.type === 'D4') lines.push(`Hi ${first}, your factory warranty on the ${c.facts.vehicle} ends ${c.facts.warrantyEnd}. We can talk through extended coverage options.`);
  else if (c.type === 'D5') lines.push(`Hi ${first}, your insurance on the ${c.facts.vehicle} renews ${c.facts.insuranceDate}. We can help you compare renewal options.`);
  else if (c.type === 'D6') lines.push(`Hi ${first}, your loan on the ${c.facts.vehicle} matures ${c.facts.loanEnd}. We can talk about trade-in options whenever you are ready.`);
  else if (c.type === 'D0_WELCOME') lines.push(es
    ? `Bienvenido a ${c.facts.dealer}, ${first}. Su ${c.facts.vehicle} ya esta en su Garaje Digital: manual del propietario, calendario de servicio y reservas con un toque.${c.facts.firstService ? ` Su primer servicio sera el ${c.facts.firstService}.` : ''}`
    : `Welcome to ${c.facts.dealer}, ${first}! Your ${c.facts.vehicle} is now in your Digital Garage: owner manual, service timeline and one-tap booking.${c.facts.firstService ? ` Your first service will be the ${c.facts.firstService}.` : ''}`);
  else if (c.type === 'D6_EQUITY') lines.push(`Hi ${first}, your ${c.facts.vehicle} is approaching its best trade-in window (around ${c.facts.equityDate}). If you are thinking about your next car, we can prepare a trade-in appraisal.`);
  else if (c.type === 'D7') lines.push(`Hi ${first}, thank you for visiting ${c.facts.dealer}. Would you share a quick review of your experience?`);
  for (const s of secondaries) {
    if (s.type === 'D3') lines.push('We can also look at accessories for your car.');
    if (s.type === 'D8_SEASONAL') lines.push(es ? `En la misma visita podemos ofrecer ${s.facts.seasonItems}.` : `${s.facts.season}: at the same visit we can also offer ${s.facts.seasonItems}.`);
    if (s.type === 'D4') lines.push(`Your factory warranty ends ${s.facts.warrantyEnd}; ask us about extended coverage.`);
    if (s.type === 'D5') lines.push(`Your insurance renews ${s.facts.insuranceDate}; we can help compare options.`);
  }
  // Opt-out lives in every email footer (signed unsubscribe link), so drafts carry no SMS-style "Reply STOP".
  return lines.join(' ').trim();
}

/* ---------- evaluation: candidates -> bundle -> policy -> queue ---------- */

/** Opportunity types this customer declined within the 12-month memory window (policy check 5). */
async function declinedTypes(db: Db, tenantId: string, customerId: string, now: Date): Promise<Set<string>> {
  return new Set((await all<{ type: string }>(db,
    `SELECT DISTINCT o.type FROM approvals a JOIN opportunities o ON o.id = a.opportunity_id
     WHERE a.tenant_id = ? AND a.reason_code = 'customer_declined' AND a.created_at >= ?
       AND o.ownership_id IN (SELECT id FROM ownerships WHERE customer_id = ?)`,
    tenantId, iso(addDays(now, -365)), customerId)).map((r) => r.type));
}

/**
 * When the planner should look at this ownership again: the earliest future date a rule could start firing
 * (service interval, warranty / insurance / loan windows, review window, snooze end), capped at 7 days because
 * mileage-based milestones depend on estimated driving. Blocked candidates are retried daily (cap and cadence lapse).
 */
export function nextCheckAt(own: OwnRow, veh: VehRow, rules: Rules, now: Date, hasBlocked: boolean): Date {
  const dates: Date[] = [addDays(now, hasBlocked ? 1 : 7)];
  const add = (d: Date | null) => { if (d && d > now) dates.push(d); };
  const lastSvc = new Date(own.last_service_at ?? own.started_at);
  add(addDays(lastSvc, rules.service.intervalDays - rules.service.dueWindowDays));
  const windowStart = (d: string | null, days: number) => (d ? addDays(new Date(d), -days) : null);
  add(windowStart(veh.warranty_end_date, rules.warranty.windowDays));
  add(windowStart(veh.insurance_renewal_date, rules.insurance.windowDays));
  add(windowStart(veh.loan_end_date, rules.loan.windowDays));
  if (own.last_service_at) add(addDays(new Date(own.last_service_at), rules.review.minDays));
  if (own.snooze_until) add(new Date(own.snooze_until));
  const peak = equityPeak(own.started_at, veh.annual_miles, veh.warranty_end_date, now);
  if (!peak.passed) add(addDays(new Date(peak.date), -60));
  return new Date(Math.max(Math.min(...dates.map((d) => d.getTime())), now.getTime() + 3600_000));
}

/** Plans the next messages for one ownership. Runs in a transaction holding the ownership row lock. */
export async function evaluateOwnership(ctx: Ctx, ownershipId: string): Promise<void> {
  await tx(ctx.db, () => evaluateLocked(ctx, ownershipId));
}

async function evaluateLocked(ctx: Ctx, ownershipId: string): Promise<void> {
  const db = ctx.db;
  const own = await get<OwnRow>(db, 'SELECT * FROM ownerships WHERE id = ? FOR UPDATE', ownershipId);
  if (!own || own.state === 'sold' || own.state === 'closed') return;
  const now = clock.now();
  if (own.state === 'snoozed' && own.snooze_until && now >= new Date(own.snooze_until)) {
    await run(db, `UPDATE ownerships SET state = 'active', snooze_until = NULL WHERE id = ?`, own.id);
    own.state = 'active';
  }
  const veh = await get<VehRow>(db, 'SELECT * FROM vehicles WHERE vin = ?', own.vin);
  const cust = await get<CustRow>(db, 'SELECT id, full_name, language, tz, phone FROM customers WHERE id = ?', own.customer_id);
  const roof = await get<RoofRow>(db, 'SELECT id, name, tz, phone FROM rooftops WHERE id = ?', own.rooftop_id);
  if (!veh || !cust || !roof) return;
  const { rules, id: ruleId } = await loadRules(db, own.tenant_id);
  const recall = await ctx.recall.openFindings(own.tenant_id, own.vin);
  let cands = generateCandidates(own, veh, rules, now, recall, roof.name).map((c) => ({ ...c, ruleId }));
  const consents = await latestConsents(db, own.tenant_id, own.customer_id);
  // A deliverable win-back already carries the due milestone, so it replaces the plain service reminder (one message,
  // not two). Without marketing consent the win-back is suppressed by the gate and the service reminder goes instead.
  const wb = cands.find((c) => c.type === 'D1_WINBACK');
  if (wb && consents.marketing === 'granted'
    && !await get(db, `SELECT 1 FROM opportunities WHERE ownership_id = ? AND dedupe_key = ? AND status IN ('sent','rejected')`, own.id, wb.dedupeKey)) {
    cands = cands.filter((c) => c.type !== 'D1' && c.type !== 'D3');
  }
  // Already booked: the visit covers service due, declined work and win-back, so do not remind about them.
  if (await get(db, `SELECT 1 FROM bookings WHERE ownership_id = ? AND status = 'confirmed' AND starts_at > ?`, own.id, iso(now))) {
    cands = cands.filter((c) => !['D1', 'D3', 'D1_WINBACK', 'D2_FOLLOWUP'].includes(c.type));
  }
  const sends = await nonSafetySends(db, own.tenant_id, own.customer_id, now);
  const declined = await declinedTypes(db, own.tenant_id, own.customer_id, now);
  const first = cust.full_name.split(' ')[0] || 'there';
  const lang = cust.language || 'en';

  // Retire open items (held or waiting for approval) that no longer apply: expired, or the rule stopped firing, e.g. a
  // repair order showed the 10,000-mile service is done, so that reminder must not reach the approval queue.
  const liveKeys = new Set(cands.map((c) => c.dedupeKey));
  for (const row of await all<{ id: string; dedupe_key: string; expires_at: string | null }>(db,
    `SELECT id, dedupe_key, expires_at FROM opportunities WHERE ownership_id = ? AND status IN ('candidate','pending_approval')`, own.id)) {
    if (!liveKeys.has(row.dedupe_key) || (row.expires_at && now > new Date(row.expires_at))) {
      await run(db, `UPDATE opportunities SET status = 'expired', suppressed_by = COALESCE(suppressed_by, 'superseded'), updated_at = ? WHERE id = ?`, clock.iso(), row.id);
    }
  }

  let blocked = false;
  for (const group of bundle(cands, now)) {
    const primary = group.primary;
    let secondaries = group.secondaries;
    // Marketing secondaries need marketing consent; without it, send the service part only.
    if (consents.marketing !== 'granted') secondaries = secondaries.filter((s) => !s.purpose.startsWith('marketing'));
    const purpose = secondaries.some((s) => s.purpose.startsWith('marketing')) && primary.purpose === 'service' ? 'marketing:bundle' : primary.purpose;
    // Already handled for this dedupe key (sent, rejected): do not re-propose the same item.
    if (await get(db, `SELECT 1 FROM opportunities WHERE ownership_id = ? AND dedupe_key = ? AND status IN ('sent','rejected')`, own.id, primary.dedupeKey)) continue;
    const oppId = await upsertOpportunity(db, own, roof, { ...primary, purpose }, secondaries);

    if (primary.tier === 'P1') {
      // P1 bypasses contact checks 4-6 but still needs consent, and sends immediately with a fixed template.
      const body = draft(primary, [], lang, first, roof.phone);
      try {
        await enqueueOutbound(db, { tenantId: own.tenant_id, rooftopId: own.rooftop_id, customerId: own.customer_id, ownershipId: own.id, opportunityId: oppId, purpose: 'safety_recall', body });
        kick('dispatch');
        await run(db, `UPDATE opportunities SET status = 'sent', updated_at = ? WHERE id = ?`, clock.iso(), oppId);
        await caseFor(ctx, own.tenant_id, own.rooftop_id, own.id, own.customer_id, 'safety', 'P1', `Recall ${primary.facts.campaign} notice sent. Advisor to call customer.`, primary.reason);
      } catch (err) {
        await run(db, `UPDATE opportunities SET suppressed_by = ?, updated_at = ? WHERE id = ?`, `consent: ${(err as Error).message}`, clock.iso(), oppId);
      }
      continue;
    }

    const input: PolicyInput = {
      purpose: purpose as PolicyInput['purpose'], tier: primary.tier, oppType: primary.type, now,
      consent: consents, ownershipState: own.state as PolicyInput['ownershipState'],
      snoozeUntil: own.snooze_until ? new Date(own.snooze_until) : null,
      nonSafetySends30d: sends.count, lastNonSafetySendAt: sends.last, unansweredCount: own.unanswered_count, declinedTypes: declined,
    };
    const verdict = evaluatePolicy(input);
    if (!verdict.allowed) {
      blocked = true;
      await run(db, `UPDATE opportunities SET status = 'candidate', suppressed_by = ?, updated_at = ? WHERE id = ?`, `${verdict.check}: ${verdict.reason}`, clock.iso(), oppId);
      continue;
    }
    const text = draft(primary, secondaries, lang, first, roof.phone);
    const factText = JSON.stringify({ ...primary.facts, ...Object.assign({}, ...secondaries.map((s) => s.facts)) });
    // Recall notices are a fixed, pre-approved template (not generated), so the draft guardrail does not apply.
    const check = primary.purpose === 'safety_recall' ? { ok: true, issues: [] as string[] } : checkDraft(text, factText);
    if (!check.ok) {
      await run(db, `UPDATE opportunities SET status = 'candidate', suppressed_by = ?, updated_at = ? WHERE id = ?`, `guardrail: ${check.issues.join('; ')}`, clock.iso(), oppId);
      continue;
    }
    await run(db, `UPDATE opportunities SET status = 'pending_approval', draft = ?, suppressed_by = NULL, updated_at = ? WHERE id = ? AND status <> 'sent'`, text, clock.iso(), oppId);
    await maybeAutoSend(ctx, own.tenant_id, oppId, primary.type, rules, text, secondaries);
  }
  await run(db, 'UPDATE ownerships SET next_check_at = ? WHERE id = ?', iso(nextCheckAt(own, veh, rules, now, blocked)), own.id);
}

/** Detects money in a draft ("$40", "40 dollars", "USD 40"). Any price means an advisor approves. */
export const mentionsPrice = (text: string): boolean => /\$\s?\d|\b\d+(\.\d+)?\s?(dollars?|usd)\b|\busd\s?\d/i.test(text);

export type AutonomyStatus =
  | { auto: true; approvals: number }
  | { auto: false; reason: 'disabled' | 'type_not_allowed' | 'warming_up' | 'downgraded' | 'bundle' | 'price'; approvals: number; detail?: string };

/**
 * Earned autonomy for one opportunity type:
 *   1. the dealer kill switch is on and the type is routine (AUTO_SEND_ALLOWED and published rules),
 *   2. advisors have approved at least `autoSendMinManual` messages of this type (warm-up),
 *   3. auto-sent messages of this type have not drawn AUTONOMY_DOWNGRADE_THRESHOLD complaints or opt-outs in 30 days.
 * The draft itself must also carry no price and no non-routine bundle (checked by the caller).
 */
export async function autonomyStatus(db: Db, tenantId: string, type: string, rules: Rules): Promise<AutonomyStatus> {
  const approvals = (await get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM approvals a JOIN opportunities o ON o.id = a.opportunity_id
    WHERE o.type = ? AND o.tenant_id = ? AND a.action = 'approve' AND a.actor <> 'system:auto-send'`, type, tenantId))?.n ?? 0;
  if (!rules.autoSendEnabled) return { auto: false, reason: 'disabled', approvals };
  if (!rules.autoSendTypes.includes(type) || !(AUTO_SEND_ALLOWED as readonly string[]).includes(type)) return { auto: false, reason: 'type_not_allowed', approvals };
  if (approvals < rules.autoSendMinManual) return { auto: false, reason: 'warming_up', approvals, detail: `${approvals}/${rules.autoSendMinManual} advisor approvals` };
  // Negative replies (complaint, problem, STOP) within 7 days of an auto-sent message of this type, last 30 days.
  const since = iso(addDays(clock.now(), -30));
  const negative = (await get<{ n: number }>(db, `SELECT COUNT(DISTINCT i.id) AS n FROM messages m
      JOIN approvals a ON a.opportunity_id = m.opportunity_id AND a.actor = 'system:auto-send' AND a.action = 'approve'
      JOIN opportunities o ON o.id = m.opportunity_id
      JOIN messages i ON i.customer_id = m.customer_id AND i.direction = 'in' AND i.created_at > m.created_at
       AND i.created_at <= to_char((m.created_at::timestamptz + interval '7 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       AND i.intent IN ('problem','stop','safety')
    WHERE m.tenant_id = ? AND m.direction = 'out' AND o.type = ? AND m.created_at >= ?`, tenantId, type, since))?.n ?? 0;
  if (negative >= AUTONOMY_DOWNGRADE_THRESHOLD) return { auto: false, reason: 'downgraded', approvals, detail: `${negative} complaints or opt-outs after auto-sent ${type} messages in 30 days` };
  return { auto: true, approvals };
}

/** Sends without an advisor when the type has earned autonomy and the draft is routine (no price, no offer bundle). */
async function maybeAutoSend(ctx: Ctx, tenantId: string, oppId: string, type: string, rules: Rules, draftText: string, secondaries: Candidate[]): Promise<void> {
  if (mentionsPrice(draftText)) return;
  if (secondaries.some((s) => s.type !== 'D3' && s.type !== 'D8_SEASONAL')) return; // warranty or insurance add-ons make it an offer
  const status = await autonomyStatus(ctx.db, tenantId, type, rules);
  if (!status.auto) return;
  await decide(ctx, oppId, 'approve', { id: 'system:auto-send', role: 'system', tenantId }, {});
}

/** Persists a candidate as an opportunity; updates in place while still open under the same dedupe key. */
async function upsertOpportunity(db: Db, own: OwnRow, roof: RoofRow, c: Candidate, secondaries: Candidate[]): Promise<string> {
  const existing = await get<{ id: string }>(db,
    `SELECT id FROM opportunities WHERE ownership_id = ? AND dedupe_key = ? AND status IN ('candidate','pending_approval')`, own.id, c.dedupeKey);
  const bundleIds = secondaries.map((s) => s.type);
  if (existing) {
    await run(db, `UPDATE opportunities SET tier = ?, score = ?, reason = ?, facts = ?, bundle = ?, purpose = ?, updated_at = ? WHERE id = ?`,
      c.tier, c.score, c.reason, JSON.stringify(c.facts), JSON.stringify(bundleIds), c.purpose, clock.iso(), existing.id);
    return existing.id;
  }
  const id = randomUUID();
  const evidence = JSON.stringify([`rule:${c.ruleId}`, `dedupe:${c.dedupeKey}`]);
  await run(db, `INSERT INTO opportunities (id, tenant_id, rooftop_id, ownership_id, type, need, tier, score, dedupe_key, status, rule_id, evidence, bundle, purpose, reason, facts, due_at, expires_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'candidate',?,?,?,?,?,?,?,?,?,?)`,
    id, own.tenant_id, own.rooftop_id, own.id, c.type, c.need, c.tier, c.score, c.dedupeKey, c.ruleId, evidence,
    JSON.stringify(bundleIds), c.purpose, c.reason, JSON.stringify(c.facts),
    c.dueAt ? iso(c.dueAt) : null, c.expiresAt ? iso(c.expiresAt) : null, clock.iso(), clock.iso());
  return id;
}

/* ---------- human decisions (approve / edit / reject / snooze) ---------- */

export type Decision = 'approve' | 'edit' | 'reject' | 'snooze';
export const REJECT_CODES = ['not_due', 'customer_declined', 'not_relevant', 'wrong_customer', 'other'] as const;
export const APPROVER_ROLES = ['approver', 'service_advisor', 'rooftop_manager', 'group_admin'];

export async function decide(ctx: Ctx, oppId: string, action: Decision, actor: { id: string; role: string; tenantId: string }, input: { text?: string; reasonCode?: string; months?: number }):
  Promise<{ ok: true; status: string; sendAt?: string; localSendAt?: string } | { ok: false; code: number; error: string }> {
  const db = ctx.db;
  if (actor.role !== 'system' && !APPROVER_ROLES.includes(actor.role)) return { ok: false, code: 403, error: 'role cannot act on approvals' };
  const opp = await get<{ id: string; tenant_id: string; ownership_id: string; status: string; draft: string | null; draft_by: string | null; purpose: string; facts: string; type: string; tier: Tier; rooftop_id: string }>(db,
    'SELECT * FROM opportunities WHERE id = ? AND tenant_id = ?', oppId, actor.tenantId);
  if (!opp) return { ok: false, code: 404, error: 'opportunity not found' };
  const now = clock.iso();
  const approval = (a: string, code: string | null, detail: unknown = {}) =>
    run(db, `INSERT INTO approvals (id, tenant_id, opportunity_id, actor, action, reason_code, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      randomUUID(), opp.tenant_id, oppId, actor.id, a, code, JSON.stringify(detail), now);

  if (action === 'snooze') {
    const months = Math.min(12, Math.max(1, input.months ?? 3));
    const until = new Date(clock.now().getTime() + months * 30 * 86_400_000);
    await tx(db, async () => {
      await run(db, `UPDATE ownerships SET state = 'snoozed', snooze_until = ?, updated_at = ?, version = version + 1 WHERE id = ?`, iso(until), now, opp.ownership_id);
      await run(db, `UPDATE opportunities SET status = 'candidate', updated_at = ? WHERE id = ?`, now, oppId);
      await approval('snooze', 'customer_request', { until: iso(until) });
      await audit(db, opp.tenant_id, actor.id, 'opportunity.snooze', oppId, { until: iso(until) });
    });
    return { ok: true, status: 'snoozed' };
  }

  if (opp.status !== 'pending_approval') return { ok: false, code: 409, error: `opportunity is ${opp.status}` };

  if (action === 'reject') {
    const code = input.reasonCode ?? '';
    if (!(REJECT_CODES as readonly string[]).includes(code)) return { ok: false, code: 422, error: 'reason_code required' };
    await tx(db, async () => {
      await run(db, `UPDATE opportunities SET status = 'rejected', updated_at = ? WHERE id = ?`, now, oppId);
      await approval('reject', code);
      await audit(db, opp.tenant_id, actor.id, 'opportunity.reject', oppId, { code });
    });
    return { ok: true, status: 'rejected' };
  }

  if (action === 'edit') {
    const text = (input.text ?? '').trim();
    if (!text) return { ok: false, code: 422, error: 'text required' };
    const check = checkDraft(text, opp.facts);
    if (!check.ok) return { ok: false, code: 422, error: `guardrails: ${check.issues.join('; ')}` };
    await tx(db, async () => {
      await run(db, `UPDATE opportunities SET draft = ?, draft_by = ?, updated_at = ? WHERE id = ?`, text, actor.id, now, oppId);
      await approval('edit', null, { length: text.length });
      await audit(db, opp.tenant_id, actor.id, 'opportunity.edit', oppId, {});
    });
    return { ok: true, status: 'pending_approval' };
  }

  // approve
  if (opp.draft_by && opp.draft_by === actor.id) return { ok: false, code: 403, error: 'approver cannot approve their own edit (four-eyes)' };
  const own = await get<{ customer_id: string; rooftop_id: string; state: string }>(db, 'SELECT customer_id, rooftop_id, state FROM ownerships WHERE id = ?', opp.ownership_id);
  if (!own) return { ok: false, code: 404, error: 'ownership missing' };
  const gate = await recheck(ctx, opp.ownership_id, opp.type, opp.tier, opp.purpose);
  if (!gate.allowed) {
    await run(db, `UPDATE opportunities SET status = 'candidate', suppressed_by = ?, updated_at = ? WHERE id = ?`, `${gate.check}: ${gate.reason}`, now, oppId);
    return { ok: false, code: 409, error: `blocked by policy: ${gate.reason}` };
  }
  // Quiet hours: approved outside the recipient's 08:00-21:00 window, the message is held until the window opens.
  const tz = (await get<{ tz: string }>(db, 'SELECT tz FROM customers WHERE id = ?', own.customer_id))?.tz ?? 'UTC';
  const plan = sendPlan(clock.now(), tz, ctx.cfg.quietHours, opp.purpose, opp.tier);
  await tx(db, async () => {
    await enqueueOutbound(db, { tenantId: opp.tenant_id, rooftopId: own.rooftop_id, customerId: own.customer_id, ownershipId: opp.ownership_id, opportunityId: oppId, purpose: opp.purpose, body: opp.draft ?? '', sendAfter: plan.held ? plan.sendAt : null });
    await run(db, `UPDATE opportunities SET status = 'sent', updated_at = ? WHERE id = ?`, now, oppId);
    await approval('approve', null, plan.held ? { scheduledFor: iso(plan.sendAt) } : {});
    await audit(db, opp.tenant_id, actor.id, 'opportunity.approve', oppId, { purpose: opp.purpose, ...(plan.held ? { scheduledFor: iso(plan.sendAt) } : {}) });
  });
  kick('dispatch');
  return plan.held
    ? { ok: true, status: 'scheduled', sendAt: iso(plan.sendAt), localSendAt: plan.localSendAt }
    : { ok: true, status: 'sent' };
}

/** Approval-time re-run of the contact policy with the opportunity's real tier and the customer's decline memory. */
async function recheck(ctx: Ctx, ownershipId: string, oppType: string, tier: Tier, purpose: string) {
  const own = (await get<OwnRow>(ctx.db, 'SELECT * FROM ownerships WHERE id = ?', ownershipId))!;
  const now = clock.now();
  const sends = await nonSafetySends(ctx.db, own.tenant_id, own.customer_id, now);
  return evaluatePolicy({
    purpose: purpose as PolicyInput['purpose'], tier, oppType, now,
    consent: await latestConsents(ctx.db, own.tenant_id, own.customer_id), ownershipState: own.state as PolicyInput['ownershipState'],
    snoozeUntil: own.snooze_until ? new Date(own.snooze_until) : null, nonSafetySends30d: sends.count, lastNonSafetySendAt: sends.last,
    unansweredCount: own.unanswered_count, declinedTypes: await declinedTypes(ctx.db, own.tenant_id, own.customer_id, now),
  });
}

/** Sets ownership state after staff or customer confirmation (possibly-sold resolution). */
export async function setOwnershipState(ctx: Ctx, ownershipId: string, action: 'confirm_sold' | 'still_owned', actorId: string): Promise<boolean> {
  const own = await get<{ tenant_id: string; vin: string; state: string }>(ctx.db, 'SELECT tenant_id, vin, state FROM ownerships WHERE id = ?', ownershipId);
  if (!own) return false;
  if (action === 'confirm_sold') {
    await endOwnership(ctx, ownershipId, 'sold', 'confirmed_sold', actorId);
  } else {
    await run(ctx.db, `UPDATE ownerships SET state = 'active', updated_at = ?, version = version + 1 WHERE id = ? AND state = 'possibly_sold'`, clock.iso(), ownershipId);
    await audit(ctx.db, own.tenant_id, actorId, 'ownership.still_owned', ownershipId, {});
  }
  await evaluateOwnership(ctx, ownershipId);
  return true;
}

/**
 * Re-evaluates live ownerships in a tenant. With dueOnly, only those whose next_check_at has passed (the scheduler's
 * sweep); without it, every live ownership (demo "run engine", seed, clock jumps). Returns how many were evaluated.
 */
export async function evaluateAll(ctx: Ctx, tenantId: string, opts: { dueOnly?: boolean } = {}): Promise<number> {
  const rows = await all<{ id: string }>(ctx.db, `SELECT id FROM ownerships WHERE tenant_id = ? AND state IN ('active','snoozed','dormant','possibly_sold')
    ${opts.dueOnly ? 'AND (next_check_at IS NULL OR next_check_at <= ?)' : ''} ORDER BY next_check_at NULLS FIRST`,
    tenantId, ...(opts.dueOnly ? [clock.iso()] : []));
  for (const r of rows) await evaluateOwnership(ctx, r.id);
  return rows.length;
}
