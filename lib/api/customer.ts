/**
 * Customer-facing API: the reply page and the Digital Garage. Both are gated by the same capability link (reply.ts),
 * which is a demo stand-in for reviewed customer authentication. They are served only on a loopback bind and are
 * rate limited per peer. Gate order: loopback → rate limit → link (a link resolve counts as a use, so it runs last).
 */
import { randomUUID } from 'node:crypto';
import { get } from '../server/db.ts';
import { audit } from '../server/audit.ts';
import { change } from '../server/bus.ts';
import { handleInbound } from '../server/inbound.ts';
import { resolveCapabilityLink, acceptUpload } from '../server/reply.ts';
import { makeGateway, garageChat, redactPII } from '../server/ai.ts';
import { caseFor } from '../server/engine.ts';
import { retrievePassages } from '../server/kb.ts';
import { applyOptOut, listNotifications, markNotificationsRead } from '../server/channel.ts';
import { verifyUnsubscribeToken } from '../server/email.ts';
import { triageDescription, triageUpload, type TriageOutcome } from '../server/triage.ts';
import { buildPassport, fallbackAnswer, passportFacts } from '../server/garage.ts';
import { availableSlots, bookSlot, bookingIcs, cancelBooking, journeyBookings } from '../server/booking.ts';
import { HttpError, json, limiters, peer, readBody, readJson, rt, text, type Handler } from './http.ts';

type Link = NonNullable<Awaited<ReturnType<typeof resolveCapabilityLink>>>;

async function customerLink(req: Request, token: string): Promise<Link> {
  const r = rt();
  if (!r.customerPagesEnabled) throw new HttpError(503, 'disabled: server is not loopback-bound');
  if (!limiters.customer.allow(peer(req))) throw new HttpError(429, 'slow down');
  const link = await resolveCapabilityLink(r.db, token);
  if (!link) throw new HttpError(404, 'link invalid or expired');
  return link;
}

const triageView = (t: TriageOutcome) => ({
  urgency: t.urgency, symbol: t.symbol, system: t.system, sound: t.sound, safety: t.safety,
  message: t.customerMessage, source: t.source, smsSent: t.smsSent,
});

/* ---------- reply page ---------- */

export const replyInfo: Handler = async (req, { token }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const row = await get<{ full_name: string; language: string; rooftop_name: string; year: number; make: string; model: string }>(r.db,
    `SELECT c.full_name, c.language, r.name AS rooftop_name, v.year, v.make, v.model
     FROM ownerships o JOIN customers c ON c.id = o.customer_id JOIN rooftops r ON r.id = o.rooftop_id JOIN vehicles v ON v.vin = o.vin
     WHERE o.id = ?`, link.ownershipId);
  if (!row) return json(404, { error: 'not found' });
  return json(200, {
    firstName: row.full_name.split(' ')[0],
    language: row.language === 'es' ? 'es' : 'en',
    rooftop: row.rooftop_name,
    vehicle: `${row.year} ${row.make} ${row.model}`,
    maxUploadMb: { image: Math.round(r.cfg.limits.imageBytes / 1048576), audio: Math.round(r.cfg.limits.audioBytes / 1048576) },
  });
};

export const replyMessage: Handler = async (req, { token }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const body = await readJson(req);
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > 1000) return json(422, { error: 'text required (max 1000 chars)' });
  const out = await handleInbound(r.ctx, { tenantId: link.tenantId, customerId: link.customerId, body: text, providerMsgId: `page:${link.linkId}:${randomUUID()}`, source: 'reply_page' });
  change(link.tenantId, 'inbound');
  if (out.status !== 'processed') return json(200, { ok: false });
  // Questions and problems get a real answer from the same guarded, grounded AI as Garage chat (vehicle facts +
  // knowledge base, numbers checked, no promises it cannot keep). Safety, STOP, snooze, sold and off-topic messages
  // keep their fixed replies.
  let reply = out.reply;
  let sources: Array<{ title: string; type: string }> = [];
  if (!out.safety && (out.intent === 'question' || out.intent === 'problem' || out.intent === 'other')) {
    const p = await buildPassport(r.ctx, link);
    if (p) {
      const gateway = makeGateway(r.db, r.ai, link.tenantId);
      const kb = await retrievePassages(r.db, gateway, link.tenantId, { make: p.vehicle.make, model: p.vehicle.model, year: p.vehicle.year }, text);
      const a = await garageChat(text, passportFacts(p), kb.passages, fallbackAnswer(p), gateway, p.customer.language);
      if (a.safety) reply = a.answer;
      // The AI could not answer from this car's sources: keep the plain "an advisor will reply" acknowledgement.
      else if ((a.source === 'model' || a.source === 'passage') && !(a.escalate && !a.citations.length)) {
        const followUp = out.caseId ? (p.customer.language === 'es' ? ' Un asesor también le responderá por correo.' : ' An advisor will also follow up by email.') : '';
        reply = `${a.answer}${followUp}`;
        sources = a.citations.map((c) => ({ title: c.title, type: kb.passages.find((x) => x.id === c.id)?.sourceType ?? 'manual' }));
      }
    }
  }
  return json(200, { ok: true, reply, safety: out.safety, sources });
};

/** Shared by the reply page and the garage: store the upload, then run AI triage on it. */
export const mediaUpload: Handler = async (req, { token }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const buf = await readBody(req, Math.max(r.cfg.limits.imageBytes, r.cfg.limits.audioBytes) + 1);
  const up = await acceptUpload(r.ctx, r.media, link, buf, r.cfg.limits);
  if (!up.ok) return json(422, { error: up.error });
  change(link.tenantId, 'media');
  const note = (new URL(req.url).searchParams.get('note') ?? '').slice(0, 500) || undefined;
  const t = await triageUpload(r.ctx, link, { mediaId: up.mediaId, caseId: up.caseId, accepted: up.accepted }, note, undefined);
  if (t.smsSent || t.urgency === 'P1') change(link.tenantId, 'queue');
  return json(201, { ok: true, kind: up.kind, strippedBytes: up.strippedBytes, triage: triageView(t) });
};

/* ---------- Digital Garage ---------- */

export const garagePassport: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  const p = await buildPassport(rt().ctx, link);
  return p ? json(200, p) : json(404, { error: 'not found' });
};

export const garageChatRoute: Handler = async (req, { token }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const body = await readJson(req);
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 500) return json(422, { error: 'question required (max 500 chars)' });
  const p = await buildPassport(r.ctx, link);
  if (!p) return json(404, { error: 'not found' });
  const gateway = makeGateway(r.db, r.ai, link.tenantId);
  const kb = await retrievePassages(r.db, gateway, link.tenantId, { make: p.vehicle.make, model: p.vehicle.model, year: p.vehicle.year }, question);
  const a = await garageChat(question, passportFacts(p), kb.passages, fallbackAnswer(p), gateway, p.customer.language);
  await audit(r.db, link.tenantId, 'customer:garage', 'garage.chat', link.linkId, { source: a.source, promptId: a.promptId, escalate: a.escalate, issues: a.issues, retrieval: kb.method, cited: a.citations.map((c) => c.id) });
  // The chat promises "an advisor will follow up": make that true. Safety wording always opens a P1 safety case.
  let caseId: string | null = null;
  if (a.safety) {
    caseId = await caseFor(r.ctx, link.tenantId, link.rooftopId, link.ownershipId, link.customerId, 'safety', 'P1',
      'Possible safety concern in Digital Garage chat', `Customer asked: "${redactPII(question)}"`);
  } else if (a.escalate) {
    caseId = await caseFor(r.ctx, link.tenantId, link.rooftopId, link.ownershipId, link.customerId, 'question', 'P3',
      'Digital Garage question needs an advisor', `Customer asked: "${redactPII(question)}"`);
  }
  if (caseId) change(link.tenantId, 'case');
  const sources = a.citations.map((c) => {
    const full = kb.passages.find((x) => x.id === c.id);
    return { title: c.title, type: full?.sourceType ?? 'manual' };
  });
  return json(200, { answer: a.answer, escalate: a.escalate, safety: a.safety, source: a.source, retrieval: kb.method, sources, caseId });
};

/** Problem described in words only. Same code-owned P1 escalation as media. */
export const garageDescribe: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  const body = await readJson(req);
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length < 3 || note.length > 500) return json(422, { error: 'Describe the problem in 3 to 500 characters.' });
  const t = await triageDescription(rt().ctx, link, note);
  change(link.tenantId, 'case');
  if (t.smsSent || t.urgency === 'P1') change(link.tenantId, 'queue');
  return json(201, { ok: true, kind: 'text', triage: triageView(t) });
};

/* ---------- booking ---------- */

export const garageSlots: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  const days = Math.min(14, Math.max(1, Number(new URL(req.url).searchParams.get('days') ?? 7) || 7));
  return json(200, await availableSlots(rt().db, link.tenantId, link.rooftopId, days));
};

export const garageBook: Handler = async (req, { token }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const body = await readJson(req);
  if (typeof body.startsAt !== 'string') return json(422, { error: 'startsAt required' });
  // Services come from the vehicle's own roadmap (never free text from the client).
  const p = await buildPassport(r.ctx, link);
  const milestone = p?.roadmap.milestones.find((m) => m.mileage === body.mileage) ?? p?.roadmap.next ?? null;
  const out = await bookSlot(r.db, link, { startsAt: body.startsAt, services: milestone?.services ?? [], milestone: milestone?.title ?? null, source: 'garage' });
  if (!out.ok) return json(out.code, { error: out.error });
  change(link.tenantId, 'booking');
  return json(201, { ok: true, booking: out.booking, local: out.local });
};

export const garageBookings: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  return json(200, { items: await journeyBookings(rt().db, link.ownershipId) });
};

export const garageCancel: Handler = async (req, { token, id }) => {
  const link = await customerLink(req, token);
  const ok = await cancelBooking(rt().db, link, id, 'customer:garage');
  if (ok) change(link.tenantId, 'booking');
  return ok ? json(200, { ok: true }) : json(404, { error: 'no such upcoming booking' });
};

export const garageIcs: Handler = async (req, { token, id }) => {
  const r = rt();
  const link = await customerLink(req, token);
  const b = (await journeyBookings(r.db, link.ownershipId)).find((x) => x.id === id);
  if (!b) return json(404, { error: 'not found' });
  const meta = await get<{ dealer: string; vehicle: string }>(r.db, `SELECT r.name AS dealer, v.year || ' ' || v.make || ' ' || v.model AS vehicle
    FROM bookings b JOIN rooftops r ON r.id = b.rooftop_id JOIN vehicles v ON v.vin = b.vin WHERE b.id = ?`, b.id);
  return text(200, bookingIcs(b, meta?.dealer ?? '', meta?.vehicle ?? ''), 'text/calendar; charset=utf-8');
};

/* ---------- in-app notifications ---------- */

export const garageNotifications: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  return json(200, await listNotifications(rt().db, link.tenantId, link.customerId));
};

export const garageNotificationsRead: Handler = async (req, { token }) => {
  const link = await customerLink(req, token);
  const body = await readJson(req);
  const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string').slice(0, 100) : 'all';
  const n = await markNotificationsRead(rt().db, link.tenantId, link.customerId, ids);
  return json(200, { ok: true, marked: n });
};

/* ---------- email unsubscribe (RFC 8058 one-click POST, and the footer link's confirm button) ---------- */

export const unsubscribe: Handler = async (req, { token }) => {
  const r = rt();
  if (!r.customerPagesEnabled) throw new HttpError(503, 'customer pages are disabled');
  if (!limiters.customer.allow(peer(req))) throw new HttpError(429, 'slow down');
  const who = verifyUnsubscribeToken(r.cfg.hmacSecret, token);
  if (!who) return json(404, { error: 'invalid unsubscribe link' });
  const exists = await get(r.db, 'SELECT 1 FROM customers WHERE tenant_id = ? AND id = ?', who.tenantId, who.customerId);
  if (!exists) return json(404, { error: 'invalid unsubscribe link' });
  await applyOptOut(r.db, who.tenantId, who.customerId, 'email_unsubscribe');
  change(who.tenantId, 'consent');
  return json(200, { ok: true, unsubscribed: ['marketing', 'service'], stillSent: ['safety_recall'] });
};
