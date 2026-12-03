/**
 * Unit and behavioural checks for the Continuum features: vector retrieval, churn scoring, OEM knowledge base,
 * triage safety override, provider adapters, gateway retry/fallback, draft guardrails, loyalty, garage chat.
 * No network: providers get a fake fetch and the gateway gets a scripted model (test/fakes.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countVectors, searchVectors, upsertVector } from '../lib/server/vector.ts';
import { EMBED_DIM } from '../lib/server/schema.ts';
import { calculateChurnRisk, churnFeatures, annualServiceValue, WINBACK_VOUCHER, type ChurnFeatures } from '../lib/server/churn.ts';
import { scheduleFor, vehicleRoadmap, equityPeak, OEM_SCHEDULES } from '../lib/server/knowledge.ts';
import { analyzeAudio, triageImage, criticalFaults, garageChat, checkDraft, classifyReply, P1_TRIAGE_TEMPLATE, type AiRecord } from '../lib/server/ai.ts';
import { GeminiProvider, createModelProvider, ProviderError } from '../lib/server/providers.ts';
import { generateCandidates, draft, DEFAULT_RULES, mileageVelocity, seasonFor } from '../lib/server/engine.ts';
import { loyaltyFor } from '../lib/server/garage.ts';
import { openDb, closeDb, run } from '../lib/server/db.ts';
import { ScriptedModel, fakeFetch } from './fakes.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-06-10T18:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

/* ---------- vector store (pgvector) ---------- */

const vec = (...head: number[]) => [...head, ...new Array(EMBED_DIM - head.length).fill(0)];

test('vector: pgvector search ranks by cosine, filters by vehicle, scopes by tenant and model, upsert replaces', async () => {
  const db = await openDb();
  const key = { tenantId: 't1', collection: 'stories', model: 'gemini/emb' };
  await upsertVector(db, key, { id: 'a', text: 'a', embedding: vec(1, 0, 0), metadata: { code: 'A' }, make: 'Toyota', vehicleModel: 'Camry' });
  await upsertVector(db, key, { id: 'b', text: 'b', embedding: vec(0.9, 0.1, 0), metadata: { code: 'B' }, make: 'Honda', vehicleModel: 'Accord' });
  await upsertVector(db, key, { id: 'c', text: 'c', embedding: vec(0, 0, 1), metadata: { code: 'C' }, make: 'Toyota', vehicleModel: 'Camry' });
  const top = await searchVectors(db, key, vec(1, 0, 0), { topK: 2 });
  assert.deepEqual(top.map((h) => h.id), ['a', 'b']);
  assert.ok(Math.abs(top[0].similarity - 1) < 1e-6);
  assert.deepEqual((await searchVectors(db, key, vec(1, 0, 0), { topK: 3, vehicle: { vehicleModel: 'Camry' } })).map((h) => h.id), ['a', 'c']);
  await upsertVector(db, key, { id: 'a', text: 'a2', embedding: vec(0, 0, 1), metadata: { code: 'A' }, make: 'Toyota', vehicleModel: 'Camry' });
  assert.equal(await countVectors(db, key), 3);
  assert.equal((await searchVectors(db, key, vec(1, 0, 0), { topK: 1 }))[0].id, 'b', 'replaced entry no longer matches its old vector');
  await assert.rejects(upsertVector(db, key, { id: 'y', text: 'y', embedding: [1, 0], metadata: {} }), /dimensions/);
  assert.deepEqual(await searchVectors(db, key, [1, 0]), [], 'query of the wrong dimension returns nothing');
  assert.equal(await countVectors(db, { ...key, tenantId: 't2' }), 0, 'other tenant sees nothing');
  assert.equal(await countVectors(db, { ...key, model: 'openai/emb' }), 0, 'other embedding model sees nothing');
  await closeDb(db);
});

/* ---------- churn (spec Phase 3 algorithm) ---------- */

const f = (o: Partial<ChurnFeatures> = {}): ChurnFeatures => ({
  daysSinceLastService: 100, expectedIntervalDays: 180, declinedServicesCount: 0, lastCsat: 5, ownershipAgeMonths: 24, warrantyExpired: false, ...o,
});

test('churn: healthy customer is LOW with no drivers', () => {
  assert.deepEqual(calculateChurnRisk(f()), { score: 0, tier: 'LOW', drivers: [] });
});

test('churn: every factor at its maximum caps at 1.0 HIGH with four named drivers', () => {
  const r = calculateChurnRisk(f({ daysSinceLastService: 300, declinedServicesCount: 3, lastCsat: 1, warrantyExpired: true }));
  assert.equal(r.score, 1);
  assert.equal(r.tier, 'HIGH');
  assert.equal(r.drivers.length, 4);
  assert.match(r.drivers[0], /^Overdue for service by 67%$/);
  assert.equal(r.drivers[1], '3 previously declined repair(s)');
});

test('churn: recency bands are >1.1 and >1.5 of the expected interval (strict)', () => {
  assert.equal(calculateChurnRisk(f({ daysSinceLastService: 198 })).score, 0, 'ratio 1.1 exactly adds nothing');
  assert.equal(calculateChurnRisk(f({ daysSinceLastService: 199 })).score, 0.15);
  assert.equal(calculateChurnRisk(f({ daysSinceLastService: 270 })).score, 0.15, 'ratio 1.5 exactly is still the lower band');
  assert.equal(calculateChurnRisk(f({ daysSinceLastService: 271 })).score, 0.35);
  assert.equal(calculateChurnRisk(f({ daysSinceLastService: 10, expectedIntervalDays: 0 })).score, 0.35, 'zero interval is clamped to 1 day');
});

test('churn: declined work is 0.15 each, capped at 0.30; CSAT 3 neutral, <=2 severe, null ignored', () => {
  assert.equal(calculateChurnRisk(f({ declinedServicesCount: 1 })).score, 0.15);
  assert.equal(calculateChurnRisk(f({ declinedServicesCount: 5 })).score, 0.3);
  assert.equal(calculateChurnRisk(f({ lastCsat: 3 })).score, 0.15);
  assert.equal(calculateChurnRisk(f({ lastCsat: 2 })).score, 0.35);
  assert.equal(calculateChurnRisk(f({ lastCsat: null })).score, 0);
});

test('churn: tier thresholds are HIGH >= 0.70 and MEDIUM >= 0.40', () => {
  const high = calculateChurnRisk(f({ daysSinceLastService: 300, lastCsat: 1 })); // 0.35 + 0.35
  assert.equal(high.score, 0.7);
  assert.equal(high.tier, 'HIGH');
  const med = calculateChurnRisk(f({ declinedServicesCount: 1, lastCsat: 3, daysSinceLastService: 199 })); // 0.15 x 3
  assert.equal(med.score, 0.45);
  assert.equal(med.tier, 'MEDIUM');
  const low = calculateChurnRisk(f({ warrantyExpired: true, lastCsat: 3 })); // 0.35
  assert.equal(low.tier, 'LOW');
});

test('churn: features from DB rows (warranty by date or miles, bad declined JSON tolerated)', () => {
  const base = { started_at: ago(900), last_service_at: ago(250), last_declined: '[{"item":"pads"},{"item":"filter"}]', last_ro_csat: 4,
    warranty_end_date: ago(-30).slice(0, 10), warranty_end_miles: 36000, estimated_miles: 20000 };
  const x = churnFeatures(base, 180, NOW);
  assert.equal(x.daysSinceLastService, 250);
  assert.equal(x.declinedServicesCount, 2);
  assert.equal(x.warrantyExpired, false);
  assert.equal(x.ownershipAgeMonths, 29);
  assert.equal(churnFeatures({ ...base, estimated_miles: 36001 }, 180, NOW).warrantyExpired, true, 'expired by miles');
  assert.equal(churnFeatures({ ...base, warranty_end_date: ago(1).slice(0, 10) }, 180, NOW).warrantyExpired, true, 'expired by date');
  assert.equal(churnFeatures({ ...base, last_declined: 'not json' }, 180, NOW).declinedServicesCount, 0);
  assert.equal(churnFeatures({ ...base, last_service_at: null }, 180, NOW).daysSinceLastService, 900, 'no RO yet: measured from purchase');
});

test('churn: annual service value comes from the OEM milestones in the next 12 months of driving', () => {
  // Camry at 25,000 driving 12,000/yr reaches the 30k milestone ($410) within the year.
  assert.equal(annualServiceValue('Toyota', 'Camry', 25000, 12000), 410);
  assert.ok(annualServiceValue('Toyota', 'Camry', 900000, 12000) > 0, 'past the table: mean milestone cost');
});

/* ---------- OEM knowledge base ---------- */

test('oem: Camry schedule matches the spec rows; unknown vehicles get the generic schedule', () => {
  const c = scheduleFor('toyota', 'CAMRY');
  assert.equal(c.source, 'oem');
  const m30 = c.milestones.find((m) => m.mileage === 30000)!;
  assert.equal(m30.estCost, 410);
  assert.equal(m30.criticality, 'critical');
  assert.ok(m30.requiredServices.includes('Brake Fluid Exchange'));
  assert.deepEqual(c.milestones.map((m) => m.mileage), [...c.milestones.map((m) => m.mileage)].sort((a, b) => a - b));
  const g = scheduleFor('Ford', 'Model T');
  assert.equal(g.source, 'generic');
  assert.ok(g.milestones.length > 0);
  for (const m of OEM_SCHEDULES) assert.ok(m.estCost > 0 && m.mileage > 0 && m.requiredServices.length > 0, `${m.make} ${m.model} ${m.mileage}`);
});

test('oem: roadmap marks completed, due and upcoming milestones and picks the actionable one', () => {
  const r = vehicleRoadmap({ make: 'Toyota', model: 'Camry', deliveredAt: ago(30 * 30.44), estimatedMiles: 29400,
    lastServiceOdometer: 20100, lastServiceAt: ago(200), now: NOW });
  const by = (mi: number) => r.items.find((i) => i.milestone.mileage === mi)!;
  assert.equal(by(20000).status, 'completed');
  assert.equal(by(10000).status, 'completed', 'earlier milestones implied by a later completed one');
  assert.equal(by(30000).status, 'due');
  assert.equal(by(30000).dueInMiles, 600);
  assert.equal(r.next?.milestone.mileage, 30000);
  const later = r.items.filter((i) => i.milestone.mileage > 30000);
  assert.ok(later.length > 0 && later.every((i) => i.status === 'upcoming'));
});

test('oem: overdue milestone is the actionable one; older missed ones roll into it', () => {
  const r = vehicleRoadmap({ make: 'Toyota', model: 'Camry', deliveredAt: ago(40 * 30.44), estimatedMiles: 33000,
    lastServiceOdometer: 9000, lastServiceAt: ago(900), now: NOW });
  assert.equal(r.next?.milestone.mileage, 30000);
  assert.equal(r.next?.status, 'overdue');
  assert.equal(r.items.filter((i) => i.status === 'due' || i.status === 'overdue').length, 1);
});

test('oem: equity peak is the month before the 36-month / 36,000-mile warranty at the driving rate', () => {
  const early = new Date('2024-02-01');
  assert.equal(equityPeak('2024-01-01', 12000, null, early).month, 35);
  assert.equal(equityPeak('2024-01-01', 18000, null, early).month, 23, 'high-mileage driver reaches 36k at month 24');
  assert.equal(equityPeak('2024-01-01', 1000, null, early).month, 35, 'capped at the 36-month term');
});

test('oem: once the equity peak has passed, the trade-in window is now, never a past date', () => {
  const now = new Date('2026-11-14T00:00:00Z');
  const p = equityPeak('2022-01-01', 12000, '2025-01-01', now);
  assert.equal(p.passed, true);
  assert.equal(p.date, '2026-11-14');
  assert.equal(equityPeak('2025-06-01', 12000, '2028-06-01', now).passed, false);
});

/* ---------- triage: fail-closed safety override ---------- */

const IMG = { mime: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
const WAV = { mime: 'audio/wav', data: Buffer.from('RIFF0000WAVE') };
const VEH = { make: 'Toyota', model: 'Camry', year: 2019 };

test('triage: the four critical faults are recognised in free text', () => {
  assert.deepEqual(criticalFaults('Red brake warning light came on and the pedal goes to the floor'), ['brake_hydraulic']);
  assert.deepEqual(criticalFaults('smoke coming from under the hood'), ['fire']);
  assert.deepEqual(criticalFaults('I smell gas and there is fuel dripping under the car'), ['fuel_leak']);
  assert.deepEqual(criticalFaults('the steering wheel locked up on the freeway'), ['steering_bind']);
  assert.deepEqual(criticalFaults('squeaky door hinge', 'tire rotation due'), []);
});

for (const [label, modelOut] of [
  ['brake hydraulic', { symbol: 'Red brake warning symbol', system: 'brakes', urgency: 'P3', description: 'Brake system indicator is lit.', safety: false, confidence: 0.8 }],
  ['fire', { symbol: 'Engine bay', system: 'engine', urgency: 'P3', description: 'Smoke is visible coming from the engine bay.', safety: false, confidence: 0.7 }],
  ['fuel leak', { symbol: 'Puddle under car', system: 'fuel', urgency: 'P2', description: 'A fuel leak is visible under the rear of the car.', safety: false, confidence: 0.6 }],
] as const) {
  test(`triage: ${label} forces P1 and the fixed template even when the model says otherwise`, async () => {
    const model = new ScriptedModel([modelOut]);
    const r = await triageImage(IMG, VEH, { model });
    assert.equal(r.urgency, 'P1');
    assert.equal(r.safety, true);
    assert.equal(r.overridden, true);
    assert.equal(r.source, 'model');
    assert.equal(r.customerMessage, P1_TRIAGE_TEMPLATE.en);
    assert.equal(model.calls[0].images?.length, 1, 'the photo itself is sent to the model');
  });
}

test('triage: steering bind in the audio transcript forces P1', async () => {
  const model = new ScriptedModel([{ sound: 'click', transcript: 'the steering wheel locked up on the freeway', system: 'steering', urgency: 'P3', description: 'Clicking sound.', safety: false, confidence: 0.5 }]);
  const r = await analyzeAudio(WAV, { ...VEH, lang: 'es' }, { model });
  assert.equal(r.urgency, 'P1');
  assert.ok(r.safetyReasons.includes('steering_bind'));
  assert.equal(r.customerMessage, P1_TRIAGE_TEMPLATE.es);
  assert.equal(model.calls[0].audio?.[0].mime, 'audio/wav', 'the model hears the recording itself');
});

test('triage: customer note alone forces P1 with the model off (fallback path)', async () => {
  const r = await triageImage(IMG, { ...VEH, note: 'There is fuel leaking from under the car' }, {});
  assert.equal(r.source, 'fallback');
  assert.equal(r.urgency, 'P1');
  assert.ok(r.safetyReasons.includes('fuel_leak'));
});

test('triage: unreadable media with the model off is never routine (P2)', async () => {
  const r = await triageImage(IMG, VEH, {});
  assert.equal(r.urgency, 'P2');
  assert.equal(r.safety, false);
});

test('triage: acoustic floor raises a "routine" grinding noise to P2; model can raise but not lower', async () => {
  const grind = await analyzeAudio(WAV, VEH, { model: new ScriptedModel([{ sound: 'grinding', transcript: '', system: 'brakes', urgency: 'P3', description: 'Metallic grinding from the front wheels during braking.', safety: false, confidence: 0.8 }]) });
  assert.equal(grind.urgency, 'P2');
  assert.equal(grind.overridden, true);
  assert.match(grind.customerMessage, /Metallic grinding/);
  const symbol = await triageImage(IMG, VEH, { model: new ScriptedModel([{ symbol: 'Oil pressure warning', system: 'engine', urgency: 'P3', description: 'Oil can symbol lit.', safety: false, confidence: 0.9 }]) });
  assert.equal(symbol.urgency, 'P1', 'oil pressure symbol floor');
  const modelP1 = await triageImage(IMG, VEH, { model: new ScriptedModel([{ symbol: 'Tire pressure', system: 'tires', urgency: 'P1', description: 'Tire looks flat.', safety: true, confidence: 0.9 }]) });
  assert.equal(modelP1.urgency, 'P1', 'model may raise urgency');
});

test('triage: model description that breaks guardrails is not shown to the customer', async () => {
  const r = await triageImage(IMG, VEH, { model: new ScriptedModel([{ symbol: 'Tire pressure', system: 'tires', urgency: 'P2', description: 'Probably fine, it is safe to drive for 500 miles.', safety: false, confidence: 0.6 }]) });
  assert.equal(r.urgency, 'P2');
  assert.doesNotMatch(r.customerMessage, /safe to drive|500/);
});

/* ---------- gateway: schema validation, one retry, deterministic fallback, ledger ---------- */

const goodTriage = { symbol: 'Check engine', system: 'engine', urgency: 'P2', description: 'Check engine light is on.', safety: false, confidence: 0.7 };

test('gateway: schema failure is retried once with the reason, then the valid answer is used', async () => {
  const rec: AiRecord[] = [];
  const model = new ScriptedModel([{ symbol: 'x', system: 'warp drive', urgency: 'P2', description: 'd', safety: false }, goodTriage]);
  const r = await triageImage(IMG, VEH, { model, record: (x) => rec.push(x) });
  assert.equal(r.source, 'model');
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].system, /previous answer was rejected: system must be one of/);
  assert.deepEqual(rec.map((x) => x.validation), ['schema_fail', 'ok']);
  assert.equal(rec[0].fallback, false);
  assert.match(rec[0].model, /^gemini\/fake-text$/);
});

test('gateway: two schema failures fall back deterministically and are recorded as fallback', async () => {
  const rec: AiRecord[] = [];
  const model = new ScriptedModel(['not an object']);
  const r = await triageImage(IMG, VEH, { model, record: (x) => rec.push(x) });
  assert.equal(r.source, 'fallback');
  assert.equal(r.urgency, 'P2');
  assert.equal(model.calls.length, 2);
  assert.deepEqual(rec.map((x) => [x.validation, x.fallback]), [['schema_fail', false], ['schema_fail', true]]);
});

test('gateway: auth errors are not retried; transient errors are retried once', async () => {
  const rec: AiRecord[] = [];
  const auth = new ScriptedModel([new ProviderError('provider http 401', 401)]);
  await triageImage(IMG, VEH, { model: auth, record: (x) => rec.push(x) });
  assert.equal(auth.calls.length, 1);
  assert.equal(rec[0].validation, 'call_fail');
  assert.equal(rec[0].fallback, true);
  const flaky = new ScriptedModel([new ProviderError('provider http 503', 503), goodTriage]);
  const r = await triageImage(IMG, VEH, { model: flaky });
  assert.equal(flaky.calls.length, 2);
  assert.equal(r.source, 'model');
});

test('gateway: classifier rules win; the model can add safety but never remove it', async () => {
  const lowered = await classifyReply('my brakes failed on the highway', { model: new ScriptedModel([{ intent: 'other', safety: false, confidence: 0.99 }]) });
  assert.equal(lowered.safety, true);
  const stop = await classifyReply('STOP', { model: new ScriptedModel([{ intent: 'booking', safety: false, confidence: 0.99 }]) });
  assert.equal(stop.intent, 'stop');
});

test('gateway: customer text is PII-redacted before it reaches the model', async () => {
  const model = new ScriptedModel([goodTriage]);
  await triageImage(IMG, { ...VEH, note: 'call me at +1 (555) 010-1234 or jo@example.test' }, { model });
  assert.doesNotMatch(model.calls[0].user, /555|jo@example/);
});

/* ---------- provider adapters (fake fetch, no network) ---------- */

const GEM = { apiKey: 'gem-secret-key', model: 'gemini-test', embedModel: 'gem-embed', baseUrl: 'https://vendor.test/v1beta' };

test('gemini: JSON-mode request shape, key in header only, fenced JSON parsed', async () => {
  const { fn, seen } = fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: '```json\n{"ok":true}\n```' }] } }] } }]);
  const p = new GeminiProvider(GEM, 1000, fn);
  assert.deepEqual(await p.generateJson({ system: 'sys', user: 'hello', images: [IMG] }), { ok: true });
  const s = seen[0];
  assert.equal(s.url, 'https://vendor.test/v1beta/models/gemini-test:generateContent');
  assert.doesNotMatch(s.url, /secret/);
  assert.equal(s.headers['x-goog-api-key'], 'gem-secret-key');
  assert.equal(s.body.systemInstruction.parts[0].text, 'sys');
  assert.equal(s.body.generationConfig.responseMimeType, 'application/json');
  assert.equal(s.body.contents[0].parts[0].inline_data.mime_type, 'image/jpeg');
  assert.equal(s.body.contents[0].parts.at(-1).text, 'hello');
});

test('gemini: batch embeddings use retrieval task types and keep order', async () => {
  const { fn, seen } = fakeFetch([{ json: { embeddings: [{ values: [1, 2] }, { values: [3, 4] }] } }]);
  const p = new GeminiProvider(GEM, 1000, fn);
  assert.deepEqual(await p.embed(['a', 'b'], 'query'), [[1, 2], [3, 4]]);
  assert.equal(seen[0].url, 'https://vendor.test/v1beta/models/gem-embed:batchEmbedContents');
  assert.equal(seen[0].body.requests[0].taskType, 'RETRIEVAL_QUERY');
  assert.equal(seen[0].body.requests[1].model, 'models/gem-embed');
  const short = fakeFetch([{ json: { embeddings: [{ values: [1] }] } }]);
  await assert.rejects(new GeminiProvider(GEM, 1000, short.fn).embed(['a', 'b'], 'document'), /mismatch/);
});

test('gemini: webm audio is rejected locally; HTTP errors carry status only, never the key or body', async () => {
  const { fn, seen } = fakeFetch([{ status: 500, json: { error: 'echo gem-secret-key' } }]);
  const p = new GeminiProvider(GEM, 1000, fn);
  await assert.rejects(p.generateJson({ system: 's', user: 'u', audio: [{ mime: 'audio/webm', data: Buffer.from('x') }] }), /not supported/);
  assert.equal(seen.length, 0);
  const err = await p.generateJson({ system: 's', user: 'u' }).catch((e) => e);
  assert.ok(err instanceof ProviderError);
  assert.equal(err.status, 500);
  assert.doesNotMatch(err.message, /secret|echo/);
});

test('providers: timeout aborts the request; factory honours AI_PROVIDER', async () => {
  const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, rej) => init.signal!.addEventListener('abort', () => rej(new Error('aborted'))));
  await assert.rejects(new GeminiProvider(GEM, 20, hang).generateJson({ system: 's', user: 'u' }), /provider timeout/);
  const cfg = { timeoutMs: 1000, gemini: GEM };
  assert.equal(createModelProvider({ ...cfg, provider: 'off' }), null);
  assert.equal(createModelProvider({ ...cfg, provider: 'gemini' })?.name, 'gemini');
});

/* ---------- drafts: milestone and win-back pass checkDraft ---------- */

test('drafts: OEM milestone and churn win-back drafts quote only facts and pass guardrails (en and es)', () => {
  const own = { id: 'o1', tenant_id: 't', rooftop_id: 'r', vin: 'SYN0001', customer_id: 'c', state: 'active', started_at: ago(34 * 30.44),
    snooze_until: null, unanswered_count: 0, last_service_at: ago(300), last_service_odometer: 20100, last_ro_csat: 1,
    last_declined: '[{"item":"brake pads"},{"item":"cabin air filter"}]' };
  for (const veh of [
    { vin: 'SYN0001', make: 'Toyota', model: 'Camry', year: 2019 },
    { vin: 'SYN0001', make: 'Tesla', model: 'Model 3', year: 2022 },
  ]) {
    const v = { ...veh, odometer: 29000, odometer_at: ago(10), warranty_end_date: ago(20).slice(0, 10), warranty_end_miles: 36000, loan_end_date: null, insurance_renewal_date: null, annual_miles: 12000 };
    const cands = generateCandidates(own, v, DEFAULT_RULES, NOW, [], 'Riverside Toyota (demo)');
    const d1 = cands.find((c) => c.type === 'D1');
    const wb = cands.find((c) => c.type === 'D1_WINBACK');
    assert.ok(d1, `${veh.model}: service candidate`);
    assert.ok(wb, `${veh.model}: HIGH churn produces a win-back`);
    assert.equal(wb.facts.voucher, WINBACK_VOUCHER.label);
    assert.equal(wb.purpose, 'marketing:winback');
    for (const c of [d1, wb]) {
      for (const lang of ['en', 'es']) {
        const text = draft(c, [], lang, 'Alex', '+15550100');
        const res = checkDraft(text, JSON.stringify(c.facts));
        assert.ok(res.ok, `${veh.model} ${c.type} ${lang}: ${res.issues.join('; ')} :: ${text}`);
      }
    }
    if (veh.make === 'Toyota') {
      assert.equal(d1.facts.estCost, '$410');
      const text = draft(d1, [], 'en', 'Alex', '');
      assert.match(text, /30,000-Mile Major Factory Milestone/);
      assert.doesNotMatch(text, /\$/, 'routine reminders carry no price (a price needs an advisor)');
      assert.match(draft(wb, [], 'en', 'Alex', ''), /\$40 Loyalty Service Voucher/);
    }
  }
});

test('drafts: guardrail rejects invented numbers, banned claims, links and phone numbers', () => {
  const facts = JSON.stringify({ milestone: '30,000-Mile Major Factory Milestone', estCost: '$410' });
  assert.equal(checkDraft('Your 30,000-Mile Major Factory Milestone is est. $410 today', facts).ok, true);
  assert.equal(checkDraft('Your service is $350', facts).ok, false);
  assert.equal(checkDraft('Brake check is free', facts).ok, false);
  assert.equal(checkDraft('It is safe to drive', facts).ok, false);
  assert.equal(checkDraft('Book at https://evil.test/x', facts).ok, false);
  assert.equal(checkDraft('Call 555 010 1234 now', facts).ok, false);
});

/* ---------- loyalty and garage chat ---------- */

test('loyalty: points per RO and tenure month map to tiers', () => {
  assert.deepEqual([loyaltyFor(0, 0).tier, loyaltyFor(0, 0).pointsToNext], ['Bronze', 300]);
  assert.equal(loyaltyFor(3, 0).tier, 'Silver');
  assert.equal(loyaltyFor(5, 30).points, 800);
  assert.equal(loyaltyFor(5, 30).tier, 'Gold');
  const top = loyaltyFor(10, 60);
  assert.equal(top.tier, 'Platinum');
  assert.equal(top.nextTier, null);
  assert.equal(loyaltyFor(1, -5).points, 100, 'negative tenure is clamped');
});

const FACTS = { vehicle: '2019 Toyota Camry', milestones: [{ title: '30,000-Mile Major Factory Milestone', mileage: '30,000', estimatedCost: '$410', status: 'due' }] };

test('garage chat: grounded model answer is accepted', async () => {
  const model = new ScriptedModel([{ answer: 'Your 30,000-Mile Major Factory Milestone is due, est. $410 at the dealer', escalate: false, citations: [] }]);
  const r = await garageChat('What is due next?', FACTS, [], 'fallback', { model });
  assert.equal(r.source, 'model');
  assert.match(r.answer, /\$410/);
  assert.match(model.calls[0].user, /FACTS: .*30,000/);
});

test('garage chat: hallucinated numbers fail the guardrail twice and the deterministic fallback is used', async () => {
  const model = new ScriptedModel([{ answer: 'That service costs $129 and is guaranteed.', escalate: false, citations: [] }]);
  const r = await garageChat('How much is my next service?', FACTS, [], 'FALLBACK', { model });
  assert.equal(model.calls.length, 2);
  assert.equal(r.source, 'fallback');
  assert.equal(r.answer, 'FALLBACK');
  assert.equal(r.escalate, true);
});

const PASSAGES = [
  { id: 'd1:0', title: '2019 Camry owner manual: tire pressure', text: 'Recommended cold tire pressure is 35 psi front and rear. Check monthly.' },
  { id: 'd2:0', title: 'Dealer FAQ: loaner cars', text: 'Loaner cars are available for visits longer than 2 hours.' },
];

test('garage chat: an answer citing a passage may quote its numbers, and returns that passage as the source', async () => {
  const model = new ScriptedModel([{ answer: 'Your Camry tires should be at 35 psi when cold.', escalate: false, citations: [1] }]);
  const r = await garageChat('What tire pressure?', FACTS, PASSAGES, 'fb', { model });
  assert.equal(r.source, 'model');
  assert.deepEqual(r.citations.map((c) => c.id), ['d1:0']);
  assert.match(model.calls[0].user, /\[1\] 2019 Camry owner manual/);
});

test('garage chat: a number from an uncited passage, or a citation that does not exist, is rejected', async () => {
  const bad = new ScriptedModel([{ answer: 'Tires at 35 psi.', escalate: false, citations: [2] }, { answer: 'Tires at 35 psi.', escalate: false, citations: [7] }]);
  const r = await garageChat('What tire pressure?', FACTS, PASSAGES, 'fb', { model: bad });
  assert.equal(bad.calls.length, 2);
  assert.notEqual(r.source, 'model');
});

test('garage chat: with the model off, the best passage is quoted with its source', async () => {
  const r = await garageChat('What tire pressure?', FACTS, PASSAGES, 'fb', {});
  assert.equal(r.source, 'passage');
  assert.match(r.answer, /35 psi/);
  assert.equal(r.citations[0].title, '2019 Camry owner manual: tire pressure');
});

test('garage chat: safety wording returns the fixed template without calling the model', async () => {
  const model = new ScriptedModel([{ answer: 'x', escalate: false }]);
  const r = await garageChat('There is smoke coming out of the dashboard', FACTS, [], 'fb', { model });
  assert.equal(r.source, 'safety_template');
  assert.equal(r.safety, true);
  assert.equal(model.calls.length, 0);
});

test('mileage velocity: measured from two readings, smoothed, clamped, ignores short gaps and rollbacks', () => {
  const prev = { odometer: 10_000, odometer_at: '2026-01-01T00:00:00Z', annual_miles: 12_000 };
  assert.equal(mileageVelocity(prev, 12_000, '2026-04-01T00:00:00Z'), Math.round(0.7 * (2000 / 90) * 365 + 0.3 * 12_000));
  assert.equal(mileageVelocity(prev, 10_100, '2026-01-05T00:00:00Z'), null, 'under 14 days');
  assert.equal(mileageVelocity(prev, 9_000, '2026-04-01T00:00:00Z'), null, 'odometer went backwards');
  assert.equal(mileageVelocity(prev, 60_000, '2026-02-01T00:00:00Z'), 40_000, 'clamped');
});

test('seasonal add-on: winter prep in Oct-Dec, spring refresh in Mar-Apr, none otherwise', () => {
  assert.equal(seasonFor(new Date('2026-11-10T00:00:00Z'))?.label, 'Winter prep');
  assert.equal(seasonFor(new Date('2026-03-10T00:00:00Z'))?.label, 'Spring refresh');
  assert.equal(seasonFor(new Date('2026-07-10T00:00:00Z')), null);
});

test('brevo: sends over HTTPS with the API key header, parsed sender and one-click unsubscribe headers; errors carry status only', async () => {
  const { BrevoEmailProvider } = await import('../lib/server/email.ts');
  const { fn, seen } = fakeFetch([{ json: { messageId: '<m1@brevo>' } }, { status: 401, json: { message: 'echo xkeysib-secret' } }]);
  const p = new BrevoEmailProvider({ apiKey: 'xkeysib-secret', from: 'TekOrbit Demo <demo@example.com>' }, fn as unknown as typeof fetch);
  const mail = { to: 'a@b.co', subject: 'S', html: '<p>h</p>', text: 't', unsubscribeUrl: 'https://x/api/unsubscribe/t' };
  assert.equal(await p.send(mail), '<m1@brevo>');
  assert.equal(seen[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(seen[0].headers['api-key'], 'xkeysib-secret');
  assert.deepEqual(seen[0].body.sender, { name: 'TekOrbit Demo', email: 'demo@example.com' });
  assert.equal(seen[0].body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  const err = await p.send(mail).catch((e: Error) => e);
  assert.match(String(err), /brevo responded 401/);
  assert.doesNotMatch(String(err), /xkeysib/);
});

test('guardrail: AI text may never promise a phone call (911 stays allowed)', () => {
  assert.equal(checkDraft('A service advisor will call you about this.', '').ok, false);
  assert.equal(checkDraft("We'll call you tomorrow.", '').ok, false);
  assert.equal(checkDraft('Please call the dealership.', '').ok, false);
  assert.equal(checkDraft('If anyone is in danger, call 911.', '911').ok, true);
  assert.equal(checkDraft('An advisor will reply by email.', '').ok, true);
});
