/**
 * Recall service. Two sources, two confidence levels:
 *
 *   model  NHTSA's public recall database (free, no key) lists recalls per make / model / year. It cannot say whether
 *          this exact car (VIN) is affected or already repaired, so these findings go to an advisor for review.
 *   vin    The DMS / manufacturer confirms the exact VINs (Tekion `recall.issued` event; the Mock Tekion DMS in the
 *          demo). These send the fixed safety notice immediately and open a P1 case.
 *
 * A daily job (refreshTenant) checks every make/model/year the dealer has on the road, one lookup per model, not per
 * car. A recall closes when a repair order reports the campaign as completed (closeRecalls).
 * Mode `mock` (default, offline) serves synthetic fixtures; `live` calls api.nhtsa.gov. Lookups are cached 24 h.
 */
import { all, get, run, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';

export interface RecallItem { campaign: string; component: string; summary: string; remedy: string }
export type RecallConfirmation = 'model' | 'vin';
export interface RecallFinding extends RecallItem { as_of: string; confirmation: RecallConfirmation; source: string }

/** Offline fixtures keyed by "make|model|year". Synthetic campaign numbers only. */
export const MOCK_RECALLS: Record<string, RecallItem[]> = {
  'Toyota|Camry|2019': [{ campaign: 'SYN-24V-001', component: 'FUEL SYSTEM', summary: 'Synthetic fixture: fuel pump may fail, engine can stall.', remedy: 'Dealer will replace fuel pump at no charge.' }],
  'Honda|Accord|2018': [{ campaign: 'SYN-25V-014', component: 'AIR BAGS', summary: 'Synthetic fixture: inflator may rupture in a crash.', remedy: 'Dealer will replace the inflator at no charge.' }],
};

const TTL_MS = 24 * 3600_000;
const modelKey = (make: string, model: string, year: number) => `${make}|${model}|${year}`;

export class RecallService {
  private readonly db: Db;
  private readonly mode: 'live' | 'mock';
  private readonly fetchImpl: typeof fetch;

  constructor(db: Db, mode: 'live' | 'mock', fetchImpl: typeof fetch = fetch) {
    this.db = db;
    this.mode = mode;
    this.fetchImpl = fetchImpl;
  }

  /** Recalls published for a make/model/year. Cached 24 h; on a live failure the last good answer is reused. */
  async modelRecalls(make: string, model: string, year: number, force = false): Promise<RecallItem[]> {
    const key = modelKey(make, model, year);
    const cached = await get<{ body: string; fetched_at: string }>(this.db, 'SELECT body, fetched_at FROM recall_cache WHERE vin = ?', key);
    if (!force && cached && clock.now().getTime() - new Date(cached.fetched_at).getTime() < TTL_MS) return JSON.parse(cached.body);
    let items: RecallItem[];
    try {
      items = this.mode === 'live' ? await this.fetchLive(make, model, year) : (MOCK_RECALLS[key] ?? []);
    } catch {
      return cached ? JSON.parse(cached.body) : []; // never invent results
    }
    await run(this.db, `INSERT INTO recall_cache (vin, body, fetched_at, source) VALUES (?,?,?,?)
      ON CONFLICT (vin) DO UPDATE SET body = EXCLUDED.body, fetched_at = EXCLUDED.fetched_at, source = EXCLUDED.source`,
      key, JSON.stringify(items), clock.iso(), this.mode);
    return items;
  }

  /** Records a finding for one VIN. A DMS confirmation upgrades an earlier model-level finding. Returns true if new or upgraded. */
  async record(tenantId: string, vin: string, it: RecallItem, confirmation: RecallConfirmation, source: string): Promise<boolean> {
    const n = await run(this.db, `INSERT INTO recall_findings (id, tenant_id, vin, campaign, component, summary, remedy, as_of, source, confirmation)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (vin, campaign) DO UPDATE SET confirmation = 'vin', source = EXCLUDED.source, as_of = EXCLUDED.as_of
        WHERE recall_findings.confirmation = 'model' AND EXCLUDED.confirmation = 'vin' AND recall_findings.status = 'open'`,
      `${vin}:${it.campaign}`, tenantId, vin, it.campaign, it.component, it.summary, it.remedy, clock.iso(), source, confirmation);
    return n > 0;
  }

  /** Daily check: every make/model/year with a live ownership, one lookup each. Returns the ownerships with new findings. */
  async refreshTenant(tenantId: string): Promise<string[]> {
    const fleet = await all<{ make: string; model: string; year: number }>(this.db,
      `SELECT DISTINCT v.make, v.model, v.year FROM ownerships o JOIN vehicles v ON v.vin = o.vin
       WHERE o.tenant_id = ? AND o.state IN ('active','snoozed','dormant','possibly_sold')`, tenantId);
    const touched = new Set<string>();
    for (const m of fleet) {
      const items = await this.modelRecalls(m.make, m.model, m.year);
      if (!items.length) continue;
      const owners = await all<{ id: string; vin: string }>(this.db,
        `SELECT o.id, o.vin FROM ownerships o JOIN vehicles v ON v.vin = o.vin
         WHERE o.tenant_id = ? AND v.make = ? AND v.model = ? AND v.year = ? AND o.state IN ('active','snoozed','dormant','possibly_sold')`,
        tenantId, m.make, m.model, m.year);
      for (const o of owners) {
        for (const it of items) if (await this.record(tenantId, o.vin, it, 'model', `nhtsa:${this.mode}`)) touched.add(o.id);
      }
    }
    if (touched.size) await audit(this.db, tenantId, 'system:recalls', 'recalls.refreshed', 'fleet', { models: fleet.length, ownershipsWithNewFindings: touched.size });
    return [...touched];
  }

  /** Marks campaigns repaired on a VIN (from a repair order). Returns how many findings closed. */
  async closeRecalls(tenantId: string, vin: string, campaigns: string[]): Promise<number> {
    if (!campaigns.length) return 0;
    return run(this.db, `UPDATE recall_findings SET status = 'closed', closed_at = ? WHERE tenant_id = ? AND vin = ? AND status = 'open' AND campaign = ANY(?)`,
      clock.iso(), tenantId, vin, campaigns);
  }

  openFindings(tenantId: string, vin: string): Promise<RecallFinding[]> {
    return all<RecallFinding>(this.db,
      `SELECT campaign, component, summary, remedy, as_of, confirmation, source FROM recall_findings WHERE tenant_id = ? AND vin = ? AND status = 'open'`, tenantId, vin);
  }

  private async fetchLive(make: string, model: string, year: number): Promise<RecallItem[]> {
    const url = `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${year}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await this.fetchImpl(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`nhtsa ${res.status}`);
      const json = (await res.json()) as { results?: Array<Record<string, string>> };
      return (json.results ?? []).map((r) => ({
        campaign: String(r.NHTSACampaignNumber ?? ''), component: String(r.Component ?? ''),
        summary: String(r.Summary ?? ''), remedy: String(r.Remedy ?? ''),
      })).filter((r) => r.campaign);
    } finally {
      clearTimeout(timer);
    }
  }
}
