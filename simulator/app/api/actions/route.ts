import { json } from '@/lib/http';
import { ActionError, closeRepairOrder, endOwnership, issueRecall, openRepairOrder, PRESETS, resell, runPreset, securityTest, sellCar, updateMileage, type PresetId } from '@/lib/actions';

export const dynamic = 'force-dynamic';

const str = (x: unknown, max = 200) => (typeof x === 'string' ? x.trim().slice(0, max) : undefined);
const strs = (x: unknown) => (Array.isArray(x) ? x.map((v) => str(v, 120)).filter((v): v is string => !!v).slice(0, 20) : []);
const email = (x: unknown) => { const e = str(x, 120); return e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : undefined; };

/** One endpoint for the console's dealership actions: { action, ...fields }. */
export async function POST(req: Request) {
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json(400, { error: 'invalid json' }); }
  try {
    switch (b.action) {
      case 'sell':
        return json(200, await sellCar({ make: str(b.make), model: str(b.model), name: str(b.name, 80), email: email(b.email),
          language: b.language === 'es' ? 'es' : 'en', marketingConsent: b.marketingConsent !== false }));
      case 'mileage':
        return json(200, { status: await updateMileage(String(b.vin), Number(b.odometer)) });
      case 'ro.open':
        return json(200, { roId: await openRepairOrder(String(b.vin), str(b.complaint, 500) ?? '') });
      case 'ro.close': {
        const story = b.diagnosis ? { diagnosis: str(b.diagnosis, 500)!, action: str(b.repair, 500) ?? 'Repaired', laborCode: str(b.laborCode, 40) ?? 'GEN-001', override: b.override === true } : null;
        return json(200, { status: await closeRepairOrder(String(b.roId), { odometer: Number(b.odometer) || undefined, csat: Number(b.csat) || undefined,
          declined: strs(b.declined), recallsCompleted: strs(b.recallsCompleted), story }) });
      }
      case 'resell':
        return json(200, { status: await resell(String(b.vin), { name: str(b.name, 80), email: email(b.email) }) });
      case 'end':
        return json(200, { status: await endOwnership(String(b.vin), str(b.reason, 60) ?? 'customer_moved') });
      case 'recall':
        return json(200, { status: await issueRecall({ campaign: (str(b.campaign, 20) ?? '').toUpperCase(), component: str(b.component, 80) ?? 'COMPONENT',
          summary: str(b.summary, 400) ?? '', remedy: str(b.remedy, 400) ?? 'Dealer will repair at no charge.', vins: strs(b.vins) }) });
      case 'preset': {
        if (!PRESETS.some((p) => p.id === b.preset)) return json(422, { error: 'unknown preset' });
        return json(200, await runPreset(b.preset as PresetId, { name: str(b.name, 80), email: email(b.email), make: str(b.make), model: str(b.model) }));
      }
      case 'security':
        if (b.kind !== 'duplicate' && b.kind !== 'tampered' && b.kind !== 'stale') return json(422, { error: 'kind must be duplicate, tampered or stale' });
        return json(200, await securityTest(b.kind));
      default:
        return json(422, { error: 'unknown action' });
    }
  } catch (err) {
    if (err instanceof ActionError) return json(422, { error: err.message });
    console.error('[actions]', err);
    return json(500, { error: 'internal error' });
  }
}
