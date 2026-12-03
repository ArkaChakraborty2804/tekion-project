/**
 * Staff API. Every handler requires a verified principal (OIDC, or dev identities on loopback with AUTH_TEST_BYPASS=1)
 * and an action from the role matrix (auth.ts), plus rooftop scope on every row. Non-PII roles get masked data.
 */
import { AUTO_SEND_ALLOWED, autonomyStatus } from '../server/engine.ts';
import { archiveDocument, listDocuments, SOURCE_TYPES, upsertDocument } from '../server/kb.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { all, get, run, tx, type Db } from '../server/db.ts';
import { clock, DAY_MS } from '../server/clock.ts';
import { audit, verifyAuditChain } from '../server/audit.ts';
import { can } from '../server/auth.ts';
import { bus, change, type ChangeEvent } from '../server/bus.ts';
import { createCapabilityLink } from '../server/reply.ts';
import { loadRules, validateRules, decide, generateCandidates, setOwnershipState, APPROVER_ROLES, REJECT_CODES, type Rules } from '../server/engine.ts';
import { eventStats } from '../server/events.ts';
import { makeGateway } from '../server/ai.ts';
import { fleetChurn } from '../server/churn.ts';
import { closedLoopAccuracy, findPrecedents } from '../server/feedback.ts';
import { runPump } from '../server/runtime.ts';
import { sendPlan, type Tier } from '../server/policy.ts';
import { API_HEADERS, headerRecord, inScope, json, listActions, maskRow, readJson, rt, staff, text, type Handler } from './http.ts';
import { authenticate } from '../server/auth.ts';

/* ---------- identity, config, dashboard, live stream ---------- */

export const health: Handler = () => json(200, { ok: true, time: clock.iso(), offsetMs: clock.offsetMs() });

export const me: Handler = async (req) => {
  const p = await staff(req);
  return json(200, { id: p.id, name: p.name, role: p.role, rooftopIds: p.rooftopIds, can: listActions(p) });
};

export const config: Handler = async (req) => {
  const p = await staff(req);
  const r = rt();
  const rooftops = (await all<{ id: string; name: string; tz: string }>(r.db, 'SELECT id, name, tz FROM rooftops WHERE tenant_id = ? ORDER BY name', p.tenantId))
    .filter((x) => inScope(p, x.id));
  return json(200, {
    rooftops, roles: APPROVER_ROLES, rejectCodes: REJECT_CODES,
    email: r.channel.email.name,
    ai: { configured: r.cfg.ai.provider, active: r.ai?.name ?? null, textModel: r.ai?.textModel ?? null, embedModel: r.ai?.embedModel ?? null },
    recallMode: r.cfg.recallMode, devTools: r.cfg.devTools, authTestBypass: r.cfg.authTestBypass,
    clockOffsetMs: clock.offsetMs(), replyEnabled: r.customerPagesEnabled, demoPublic: r.cfg.demoPublic,
  });
};

export const dashboard: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const t = p.tenantId;
  const since7 = new Date(clock.now().getTime() - 7 * DAY_MS).toISOString();
  return json(200, {
    queue: await all<{ status: string; n: number }>(db, `SELECT status, COUNT(*) AS n FROM opportunities WHERE tenant_id = ? GROUP BY status`, t),
    cases: await all<{ priority: string; status: string; n: number }>(db, `SELECT priority, status, COUNT(*) AS n FROM cases WHERE tenant_id = ? AND status <> 'resolved' GROUP BY priority, status`, t),
    sent7d: (await get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND direction = 'out' AND status = 'sent' AND created_at >= ?`, t, since7))?.n ?? 0,
    optedOut: (await get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM (SELECT DISTINCT ON (customer_id) consent_type FROM consents
       WHERE tenant_id = ? AND purpose = 'marketing' ORDER BY customer_id, captured_at DESC, seq DESC) latest WHERE consent_type = 'revoked'`, t))?.n ?? 0,
    ownerships: await all<{ state: string; n: number }>(db, `SELECT state, COUNT(*) AS n FROM ownerships WHERE tenant_id = ? GROUP BY state`, t),
    events: await eventStats(db, t),
    recallOpen: (await get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM recall_findings WHERE tenant_id = ? AND status = 'open'`, t))?.n ?? 0,
    inbound7d: (await get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= ?`, t, since7))?.n ?? 0,
    // Outbound messages per day (last 14 days) by purpose family, for the activity chart.
    daily: await all<{ day: string; safety: number; service: number; marketing: number }>(db,
      `SELECT substr(created_at, 1, 10) AS day,
              COUNT(*) FILTER (WHERE purpose = 'safety_recall') AS safety, COUNT(*) FILTER (WHERE purpose = 'service') AS service,
              COUNT(*) FILTER (WHERE purpose LIKE 'marketing%') AS marketing
       FROM messages WHERE tenant_id = ? AND direction = 'out' AND created_at >= ? GROUP BY day ORDER BY day`,
      t, new Date(clock.now().getTime() - 14 * DAY_MS).toISOString()),
    // Why candidates are being held back right now (contact policy doing its job).
    held: await all<{ check: string; n: number }>(db,
      `SELECT split_part(suppressed_by, ':', 1) AS "check", COUNT(*) AS n FROM opportunities
       WHERE tenant_id = ? AND status = 'candidate' AND suppressed_by IS NOT NULL GROUP BY 1 ORDER BY n DESC`, t),
  });
};

/** Server-sent change notifications for the caller's tenant. Fetched with the same auth header as other calls. */
export const stream: Handler = async (req) => {
  const r = rt();
  const p = await authenticate({ db: r.db, cfg: r.cfg, verifier: r.verifier }, headerRecord(req));
  if (!p) return json(401, { error: 'authentication required' });
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (s: string) => { try { ctrl.enqueue(enc.encode(s)); } catch { cleanup(); } };
      send(': connected\n\n');
      const onChange = (ev: ChangeEvent) => {
        if (ev.tenantId === p.tenantId) send(`event: change\ndata: ${JSON.stringify({ kind: ev.kind, at: ev.at })}\n\n`);
      };
      bus.on('change', onChange);
      const hb = setInterval(() => send(': hb\n\n'), 25_000);
      cleanup = () => { clearInterval(hb); bus.off('change', onChange); };
      req.signal.addEventListener('abort', () => { cleanup(); try { ctrl.close(); } catch { /* already closed */ } });
    },
    cancel() { cleanup(); },
  });
  return new Response(body, {
    headers: { ...API_HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' },
  });
};

export const metrics: Handler = async (req) => {
  const p = await staff(req, 'audit_read');
  const { db } = rt();
  const ev = await eventStats(db, p.tenantId);
  const lines = [
    `# TYPE loyalty_events gauge`,
    `loyalty_events{status="pending"} ${ev.pending}`,
    `loyalty_events{status="dead"} ${ev.dead}`,
    `loyalty_events{status="done"} ${ev.done}`,
    `# TYPE loyalty_opportunities gauge`,
    ...(await all<{ status: string; n: number }>(db, `SELECT status, COUNT(*) AS n FROM opportunities WHERE tenant_id = ? GROUP BY status`, p.tenantId))
      .map((x) => `loyalty_opportunities{status="${x.status}"} ${x.n}`),
  ];
  return text(200, lines.join('\n') + '\n');
};

/* ---------- approval queue ---------- */

export const queue: Handler = async (req) => {
  const p = await staff(req, 'read');
  const status = new URL(req.url).searchParams.get('status') ?? 'pending_approval';
  const rows = await all<Record<string, any>>(rt().db,
    `SELECT o.id, o.type, o.need, o.tier, o.score, o.status, o.purpose, o.reason, o.facts, o.draft, o.bundle, o.due_at, o.expires_at,
            o.created_at, o.rooftop_id, o.ownership_id, c.id AS customer_id, c.full_name, c.language, c.tz AS customer_tz, v.year, v.make, v.model, r.name AS rooftop_name
     FROM opportunities o
     JOIN ownerships ow ON ow.id = o.ownership_id JOIN customers c ON c.id = ow.customer_id
     JOIN vehicles v ON v.vin = ow.vin JOIN rooftops r ON r.id = o.rooftop_id
     WHERE o.tenant_id = ? AND o.status = ? ORDER BY o.tier ASC, o.score DESC LIMIT 200`, p.tenantId, status);
  const now = clock.now();
  const qh = rt().cfg.quietHours;
  const items = rows.filter((x) => inScope(p, x.rooftop_id)).map((x) => {
    const plan = sendPlan(now, x.customer_tz ?? 'UTC', qh, x.purpose, x.tier as Tier);
    return { ...maskRow(p, x), sendPlan: { held: plan.held, localNow: plan.localNow, localSendAt: plan.localSendAt } };
  });
  return json(200, { items });
};

export const decideOpp: Handler = async (req, { id }) => {
  const p = await staff(req, 'decide');
  const r = rt();
  const opp = await get<{ rooftop_id: string }>(r.db, 'SELECT rooftop_id FROM opportunities WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  if (!opp || !inScope(p, opp.rooftop_id)) return json(404, { error: 'not found' });
  const body = await readJson(req);
  const action = body.action;
  if (!['approve', 'edit', 'reject', 'snooze'].includes(action)) return json(422, { error: 'action must be approve|edit|reject|snooze' });
  const out = await decide(r.ctx, id, action, { id: p.id, role: p.role, tenantId: p.tenantId }, {
    text: typeof body.text === 'string' ? body.text : undefined,
    reasonCode: typeof body.reasonCode === 'string' ? body.reasonCode : undefined,
    months: typeof body.months === 'number' ? body.months : undefined,
  });
  if (!out.ok) return json(out.code, { error: out.error });
  change(p.tenantId, 'queue');
  return json(200, out);
};

export const precedents: Handler = async (req, { id }) => {
  const p = await staff(req, 'read');
  const r = rt();
  const o = await get<{ rooftop_id: string; reason: string | null; type: string; make: string; model: string }>(r.db,
    `SELECT o.rooftop_id, o.reason, o.type, v.make, v.model FROM opportunities o
     JOIN ownerships ow ON ow.id = o.ownership_id JOIN vehicles v ON v.vin = ow.vin
     WHERE o.id = ? AND o.tenant_id = ?`, id, p.tenantId);
  if (!o || !inScope(p, o.rooftop_id)) return json(404, { error: 'not found' });
  const complaint = o.reason ?? `scheduled ${o.type} service`;
  return json(200, await findPrecedents(r.db, makeGateway(r.db, r.ai, p.tenantId), p.tenantId, complaint, o.model));
};

/* ---------- customers and Customer 360 ---------- */

export const customers: Handler = async (req) => {
  const p = await staff(req, 'read');
  const q = `%${(new URL(req.url).searchParams.get('q') ?? '').slice(0, 60)}%`;
  const rows = await all<{ id: string; full_name: string; rooftop_id: string; language: string; party_id: string | null }>(rt().db,
    `SELECT id, full_name, rooftop_id, language, party_id FROM customers WHERE tenant_id = ? AND (full_name ILIKE ? OR party_id ILIKE ?) ORDER BY full_name LIMIT 50`,
    p.tenantId, q, q);
  return json(200, { items: rows.filter((x) => inScope(p, x.rooftop_id)).map((x) => (can(p, 'pii_read') ? x : { ...x, full_name: null })) });
};

export const customer360: Handler = async (req, { id }) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const c = await get<Record<string, any>>(db, 'SELECT * FROM customers WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  if (!c || !inScope(p, c.rooftop_id)) return json(404, { error: 'not found' });
  const pii = can(p, 'pii_read');
  const { phone_hash: _ph, email_hash: _eh, ...safe } = c;
  return json(200, {
    customer: pii ? safe : { ...safe, full_name: null, phone: null, email: null },
    ownerships: await all(db, `SELECT o.id, o.vin, o.state, o.started_at, o.snooze_until, o.unanswered_count, o.last_service_at, o.last_service_odometer, o.last_ro_csat, v.year, v.make, v.model, v.odometer, v.warranty_end_date, v.loan_end_date, v.insurance_renewal_date
                         FROM ownerships o JOIN vehicles v ON v.vin = o.vin WHERE o.customer_id = ? ORDER BY o.started_at DESC`, c.id),
    consents: await all(db, `SELECT purpose, consent_type, source, captured_at FROM consents WHERE tenant_id = ? AND customer_id = ? ORDER BY captured_at DESC LIMIT 50`, p.tenantId, c.id),
    opportunities: await all(db, `SELECT id, type, tier, status, purpose, reason, created_at FROM opportunities WHERE tenant_id = ? AND ownership_id IN (SELECT id FROM ownerships WHERE customer_id = ?) ORDER BY created_at DESC LIMIT 50`, p.tenantId, c.id),
    messages: (await all<Record<string, any>>(db, `SELECT id, direction, purpose, status, subject, body, intent, email_status, (email_html IS NOT NULL) AS has_email,
        created_at, send_after, sent_at FROM messages WHERE tenant_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 100`, p.tenantId, c.id))
      .map((m) => (pii ? m : { ...m, subject: '[hidden]', body: '[hidden]' })),
    cases: await all(db, `SELECT id, kind, priority, status, summary, created_at FROM cases WHERE tenant_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 50`, p.tenantId, c.id),
  });
};

export const ownershipState: Handler = async (req, { id }) => {
  const p = await staff(req, 'decide');
  const r = rt();
  const own = await get<{ rooftop_id: string }>(r.db, 'SELECT rooftop_id FROM ownerships WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  if (!own || !inScope(p, own.rooftop_id)) return json(404, { error: 'not found' });
  const body = await readJson(req);
  if (body.action !== 'confirm_sold' && body.action !== 'still_owned') return json(422, { error: 'action must be confirm_sold|still_owned' });
  const ok = await setOwnershipState(r.ctx, id, body.action, p.id);
  change(p.tenantId, 'ownership');
  return json(ok ? 200 : 404, { ok });
};

/** One capability link gates both customer pages (reply page and Digital Garage). Loopback binds only. */
export const replyLink: Handler = async (req, { id }) => {
  const p = await staff(req, 'decide');
  const r = rt();
  const c = await get<{ rooftop_id: string }>(r.db, 'SELECT rooftop_id FROM customers WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  if (!c || !inScope(p, c.rooftop_id)) return json(404, { error: 'not found' });
  const own = await get<{ id: string }>(r.db, `SELECT id FROM ownerships WHERE customer_id = ? AND state IN ('active','snoozed','possibly_sold','dormant') ORDER BY started_at DESC LIMIT 1`, id);
  if (!own) return json(409, { error: 'no open ownership' });
  if (!r.customerPagesEnabled) return json(409, { error: 'reply links are disabled: server is not loopback-bound (security review pending)' });
  const link = await createCapabilityLink(r.db, p.tenantId, own.id);
  const base = r.cfg.publicBaseUrl.replace(/\/$/, '');
  return json(201, { url: `${base}/reply/${link.token}`, garageUrl: `${base}/garage/${link.token}`, expiresAt: link.expiresAt });
};

/* ---------- cases and media ---------- */

export const cases: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const status = new URL(req.url).searchParams.get('status') ?? 'open';
  const rows = await all<Record<string, any>>(db,
    `SELECT k.id, k.kind, k.priority, k.status, k.summary, k.body, k.created_at, k.acked_by, k.acked_at, k.rooftop_id, k.customer_id, c.full_name
     FROM cases k JOIN customers c ON c.id = k.customer_id
     WHERE k.tenant_id = ? AND k.status = ? ORDER BY k.priority ASC, k.created_at ASC LIMIT 200`, p.tenantId, status);
  const items = await Promise.all(rows.filter((x) => inScope(p, x.rooftop_id)).map(async (x) => ({
    ...maskRow(p, x),
    media: await all<{ id: string; kind: string; mime: string; bytes: number }>(db, `SELECT id, kind, mime, bytes FROM media WHERE case_id = ? AND deleted_at IS NULL`, x.id),
  })));
  return json(200, { items });
};

export const caseDetail: Handler = async (req, { id }) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const k = await get<Record<string, any>>(db,
    `SELECT k.id, k.kind, k.priority, k.status, k.summary, k.body, k.created_at, k.acked_by, k.acked_at, k.resolution, k.rooftop_id, k.customer_id, k.ownership_id, c.full_name
     FROM cases k JOIN customers c ON c.id = k.customer_id WHERE k.id = ? AND k.tenant_id = ?`, id, p.tenantId);
  if (!k || !inScope(p, k.rooftop_id)) return json(404, { error: 'not found' });
  const triage = await all(db,
    `SELECT id, media_id, kind, symbol, sound, system, urgency, description, transcript, safety, safety_reasons, overridden, confidence, source, customer_message, created_at
     FROM triage_results WHERE case_id = ? AND tenant_id = ? ORDER BY created_at DESC`, k.id, p.tenantId);
  const diagnostics = await all(db,
    `SELECT id, source_kind, complaint, hypothesis, labor_code, confidence, method, retrieval, precedents, resolved_story_id, created_at
     FROM diagnostics WHERE case_id = ? AND tenant_id = ? ORDER BY created_at DESC`, k.id, p.tenantId);
  const media = await all(db, `SELECT id, kind, mime, bytes FROM media WHERE case_id = ? AND deleted_at IS NULL`, k.id);
  return json(200, { ...maskRow(p, k), media, triage, diagnostics });
};

async function caseInScope(db: Db, p: Awaited<ReturnType<typeof staff>>, id: string): Promise<boolean> {
  const k = await get<{ rooftop_id: string }>(db, 'SELECT rooftop_id FROM cases WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  return !!k && inScope(p, k.rooftop_id);
}

export const ackCase: Handler = async (req, { id }) => {
  const p = await staff(req, 'case_ack');
  const { db } = rt();
  if (!await caseInScope(db, p, id)) return json(404, { error: 'not found' });
  const n = await run(db, `UPDATE cases SET status = 'acknowledged', acked_by = ?, acked_at = ? WHERE id = ? AND status = 'open'`, p.id, clock.iso(), id);
  if (n) await audit(db, p.tenantId, p.id, 'case.acked', id, {});
  change(p.tenantId, 'case');
  return json(n ? 200 : 409, { ok: n === 1 });
};

export const resolveCase: Handler = async (req, { id }) => {
  const p = await staff(req, 'case_ack');
  const { db } = rt();
  if (!await caseInScope(db, p, id)) return json(404, { error: 'not found' });
  const body = await readJson(req);
  const resolution = typeof body.resolution === 'string' ? body.resolution.slice(0, 500) : '';
  if (!resolution) return json(422, { error: 'resolution required' });
  const n = await run(db, `UPDATE cases SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ? AND status <> 'resolved'`, clock.iso(), resolution, id);
  if (n) await audit(db, p.tenantId, p.id, 'case.resolved', id, { resolution });
  change(p.tenantId, 'case');
  return json(n ? 200 : 409, { ok: n === 1 });
};

/** Customer media for staff with PII access. Served sandboxed so an upload can never run as a page. */
export const mediaFile: Handler = async (req, { id }) => {
  const p = await staff(req, 'pii_read');
  const { db } = rt();
  const m = await get<{ path: string; mime: string; rooftop_id: string; deleted_at: string | null }>(db,
    `SELECT m.path, m.mime, m.deleted_at, k.rooftop_id FROM media m JOIN cases k ON k.id = m.case_id WHERE m.id = ? AND m.tenant_id = ?`, id, p.tenantId);
  if (!m || !inScope(p, m.rooftop_id)) return json(404, { error: 'not found' });
  if (m.deleted_at) return json(410, { error: 'deleted by retention policy' });
  const buf = await readFile(m.path);
  return new Response(new Uint8Array(buf), {
    headers: {
      ...API_HEADERS, 'Content-Type': m.mime, 'Content-Length': String(buf.length), 'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
};

/** The rendered email exactly as sent (link token redacted), for staff with PII access. Sandboxed, no scripts. */
export const messageEmail: Handler = async (req, { id }) => {
  const p = await staff(req, 'pii_read');
  const { db } = rt();
  const m = await get<{ email_html: string | null; rooftop_id: string }>(db, 'SELECT email_html, rooftop_id FROM messages WHERE id = ? AND tenant_id = ?', id, p.tenantId);
  if (!m || !inScope(p, m.rooftop_id) || !m.email_html) return json(404, { error: 'not found' });
  return new Response(m.email_html, {
    headers: {
      ...API_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox", 'X-Frame-Options': 'SAMEORIGIN',
    },
  });
};

/* ---------- rules (guardrailed, versioned) ---------- */

async function mergeRules(db: Db, tenantId: string, incoming: unknown): Promise<Rules> {
  const base = (await loadRules(db, tenantId)).rules;
  if (!incoming || typeof incoming !== 'object') return base;
  const patch = incoming as Partial<Rules>;
  const merged: Rules = { ...base };
  for (const k of Object.keys(base) as Array<keyof Rules>) {
    const v = patch[k];
    if (v === undefined) continue;
    (merged as any)[k] = typeof base[k] === 'object' && !Array.isArray(base[k]) ? { ...(base[k] as object), ...(v as object) } : v;
  }
  return merged;
}

export const rules: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const versions = await all(db, `SELECT id, version, status, created_by, created_at, published_at FROM rule_versions WHERE tenant_id = ? ORDER BY version DESC LIMIT 20`, p.tenantId);
  return json(200, { published: await loadRules(db, p.tenantId), defaults: (await loadRules(db, 'none')).rules, versions });
};

/** Dry run: candidate counts per type under the proposed rules, nothing persisted. */
export const previewRules: Handler = async (req) => {
  const p = await staff(req, 'rules_edit');
  const { db } = rt();
  const merged = await mergeRules(db, p.tenantId, (await readJson(req)).rules);
  const errors = validateRules(merged);
  if (errors.length) return json(422, { errors });
  const now = clock.now();
  const rows = await all<Record<string, any>>(db,
    `SELECT o.*, v.make, v.model, v.year, v.odometer, v.odometer_at, v.warranty_end_date, v.warranty_end_miles, v.loan_end_date, v.insurance_renewal_date, v.annual_miles, r.name AS rooftop_name
     FROM ownerships o JOIN vehicles v ON v.vin = o.vin JOIN rooftops r ON r.id = o.rooftop_id
     WHERE o.tenant_id = ? AND o.state IN ('active','snoozed','dormant')`, p.tenantId);
  const counts: Record<string, number> = {};
  for (const o of rows) {
    if (!inScope(p, o.rooftop_id)) continue;
    for (const c of generateCandidates(o as any, o as any, merged, now, [], o.rooftop_name)) counts[c.type] = (counts[c.type] ?? 0) + 1;
  }
  return json(200, { valid: true, counts, ownershipsEvaluated: rows.length });
};

export const saveRules: Handler = async (req) => {
  const p = await staff(req, 'rules_edit');
  const { db } = rt();
  const merged = await mergeRules(db, p.tenantId, (await readJson(req)).rules);
  const errors = validateRules(merged);
  if (errors.length) return json(422, { errors });
  const id = randomUUID();
  await tx(db, async () => {
    const v = (await get<{ v: number }>(db, 'SELECT COALESCE(MAX(version), 0) AS v FROM rule_versions WHERE tenant_id = ?', p.tenantId))?.v ?? 0;
    await run(db, `INSERT INTO rule_versions (id, tenant_id, version, body, status, created_by, created_at) VALUES (?,?,?,?,'draft',?,?)`,
      id, p.tenantId, v + 1, JSON.stringify(merged), p.id, clock.iso());
    await audit(db, p.tenantId, p.id, 'rules.draft', id, { version: v + 1 });
  });
  return json(201, { id });
};

export const publishRules: Handler = async (req, { id }) => {
  const p = await staff(req, 'rules_publish');
  const { db } = rt();
  const row = await get<{ body: string; version: number }>(db, `SELECT body, version FROM rule_versions WHERE id = ? AND tenant_id = ? AND status = 'draft'`, id, p.tenantId);
  if (!row) return json(404, { error: 'draft not found' });
  const errors = validateRules(JSON.parse(row.body));
  if (errors.length) return json(422, { errors });
  await tx(db, async () => {
    await run(db, `UPDATE rule_versions SET status = 'retired' WHERE tenant_id = ? AND status = 'published'`, p.tenantId);
    await run(db, `UPDATE rule_versions SET status = 'published', published_at = ? WHERE id = ?`, clock.iso(), id);
    await audit(db, p.tenantId, p.id, 'rules.published', id, { version: row.version });
  });
  return json(200, { ok: true, version: row.version });
};

/* ---------- analytics, audit, ops ---------- */

export const churnAnalytics: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const scope = p.rooftopIds.includes('*') ? null : p.rooftopIds;
  const f = await fleetChurn(db, p.tenantId, scope, (await loadRules(db, p.tenantId)).rules.service.intervalDays, clock.now());
  const mask = (x: (typeof f.all)[number]) => (can(p, 'pii_read') ? x : { ...x, customer: null });
  return json(200, { ...f, top: f.top.map(mask), all: f.all.map(mask) });
};

export const accuracyAnalytics: Handler = async (req) => {
  const p = await staff(req, 'read');
  return json(200, await closedLoopAccuracy(rt().db, p.tenantId));
};

export const auditLog: Handler = async (req) => {
  const p = await staff(req, 'audit_read');
  const limit = Math.min(200, Number(new URL(req.url).searchParams.get('limit') ?? 100) || 100);
  return json(200, { items: await all(rt().db, `SELECT seq, actor, action, subject, detail, created_at FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?`, p.tenantId, limit) });
};

/**
 * AI ledger: every model call with its capability, model, schema validation, latency and whether the rules fallback
 * was used. Inputs are stored only as hashes; outputs are not returned here (they can quote redacted customer text).
 */
export const aiLedger: Handler = async (req) => {
  const p = await staff(req, 'audit_read');
  const { db } = rt();
  const since = new Date(clock.now().getTime() - 7 * DAY_MS).toISOString();
  return json(200, {
    summary: await all(db, `SELECT capability, COUNT(*) AS calls, COUNT(*) FILTER (WHERE validation = 'ok') AS ok,
        COUNT(*) FILTER (WHERE used_fallback = 1) AS fallbacks, ROUND(AVG(latency_ms)) AS avg_ms, MAX(created_at) AS last_at, MAX(model) AS model
      FROM ai_calls WHERE tenant_id = ? AND created_at >= ? GROUP BY capability ORDER BY calls DESC`, p.tenantId, since),
    items: await all(db, `SELECT capability, prompt_id, model, validation, latency_ms, used_fallback, created_at FROM ai_calls
      WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100`, p.tenantId),
  });
};

export const auditVerify: Handler = async (req) => {
  await staff(req, 'audit_read');
  return json(200, await verifyAuditChain(rt().db));
};

export const pumpEvents: Handler = async (req) => {
  const p = await staff(req, 'rules_publish');
  const out = await runPump();
  change(p.tenantId, 'event');
  return json(200, out);
};

/* ---------- knowledge base (RAG sources) ---------- */

export const kbList: Handler = async (req) => {
  const p = await staff(req, 'read');
  return json(200, { items: await listDocuments(rt().db, p.tenantId) });
};

export const kbUpsert: Handler = async (req) => {
  const p = await staff(req, 'rules_edit');
  const b = await readJson(req);
  const str = (x: unknown, max: number) => (typeof x === 'string' && x.trim() && x.length <= max ? x.trim() : null);
  const year = (x: unknown) => (Number.isInteger(x) && (x as number) >= 1990 && (x as number) <= 2100 ? (x as number) : null);
  const title = str(b.title, 200);
  const body = str(b.body, 20_000);
  if (!title || !body) return json(422, { error: 'title (max 200) and body (max 20000) required' });
  if (!(SOURCE_TYPES as readonly string[]).includes(b.sourceType)) return json(422, { error: `sourceType must be one of ${SOURCE_TYPES.join(', ')}` });
  const id = await upsertDocument(rt().db, p.tenantId, {
    id: str(b.id, 80) ?? undefined, title, body, sourceType: b.sourceType,
    make: str(b.make, 40), model: b.make ? str(b.model, 60) : null, yearFrom: year(b.yearFrom), yearTo: year(b.yearTo),
  }, p.id);
  return json(200, { ok: true, id });
};

export const kbArchive: Handler = async (req, { id }) => {
  const p = await staff(req, 'rules_edit');
  return (await archiveDocument(rt().db, p.tenantId, id, p.id)) ? json(200, { ok: true }) : json(404, { error: 'not found' });
};

/* ---------- autonomy (earned auto-send) and service calendar ---------- */

/** Per message type: can it auto-send, how many advisor approvals it has, and what it sent in the last 30 days. */
export const autonomy: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const { rules } = await loadRules(db, p.tenantId);
  const since = new Date(clock.now().getTime() - 30 * DAY_MS).toISOString();
  const sent = await all<{ type: string; auto: number; advisor: number }>(db, `SELECT o.type,
      COUNT(*) FILTER (WHERE a.actor = 'system:auto-send') AS auto, COUNT(*) FILTER (WHERE a.actor <> 'system:auto-send') AS advisor
    FROM approvals a JOIN opportunities o ON o.id = a.opportunity_id
    WHERE a.tenant_id = ? AND a.action = 'approve' AND a.created_at >= ? GROUP BY o.type`, p.tenantId, since);
  const types = [...new Set([...AUTO_SEND_ALLOWED, ...sent.map((x) => x.type)])];
  const items = await Promise.all(types.map(async (type) => ({
    type, eligible: (AUTO_SEND_ALLOWED as readonly string[]).includes(type), ...(await autonomyStatus(db, p.tenantId, type, rules)),
    last30d: sent.find((x) => x.type === type) ?? { auto: 0, advisor: 0 },
  })));
  return json(200, { enabled: rules.autoSendEnabled, warmup: rules.autoSendMinManual, items });
};

/** Upcoming bookings for the service desk (next 14 days), with DMS sync status. */
export const bookings: Handler = async (req) => {
  const p = await staff(req, 'read');
  const { db } = rt();
  const rows = await all<Record<string, any>>(db, `SELECT b.id, b.rooftop_id, r.tz, b.starts_at, b.ends_at, b.bay, b.services, b.milestone, b.status, b.dms_status,
      b.dms_appointment_id, b.vin, v.year, v.make, v.model, c.full_name
    FROM bookings b JOIN vehicles v ON v.vin = b.vin JOIN customers c ON c.id = b.customer_id JOIN rooftops r ON r.id = b.rooftop_id
    WHERE b.tenant_id = ? AND b.starts_at >= ? AND b.starts_at <= ? ORDER BY b.starts_at, b.bay`,
    p.tenantId, clock.iso(), new Date(clock.now().getTime() + 14 * DAY_MS).toISOString());
  return json(200, { items: rows.filter((r) => inScope(p, r.rooftop_id)).map((r) => maskRow(p, { ...r, services: JSON.parse(r.services) })) });
};
