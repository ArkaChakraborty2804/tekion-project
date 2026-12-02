/**
 * Channel service: consent ledger, outbox and delivery (email + in-app notification).
 *
 * Outbound is an outbox: enqueueOutbound writes a `queued` message inside the caller's transaction; dispatchQueued
 * delivers it later. Delivery claims one message at a time (queued -> sending, FOR UPDATE SKIP LOCKED), commits,
 * then talks to the email provider outside any transaction, so a slow SMTP server never holds database locks and
 * several workers never send the same message. A message stuck in `sending` (crash mid-send) is re-queued after
 * STALE_SENDING_MS: delivery is at-least-once.
 *
 * Every delivered message becomes an in-app notification in the customer's Digital Garage. It is also emailed when
 * the customer has a deliverable address. Consent is checked again at send time (defense in depth, fail closed).
 */
import { randomUUID } from 'node:crypto';
import { all, get, run, tx, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';
import { isDeliverable, PreviewEmailProvider, renderEmail, unsubscribeToken, type EmailProvider } from './email.ts';
import { createCapabilityLink, EMAIL_LINK_TTL_HOURS } from './links.ts';

/** What dispatch needs to deliver: the email provider and how to build links back to this server. */
export interface Channel {
  readonly email: EmailProvider;
  readonly publicBaseUrl: string;
  readonly hmacSecret: string;
}

/** A channel that renders and records but never sends (seed, eval, tests). */
export const previewChannel = (cfg: { publicBaseUrl: string; hmacSecret: string }): Channel =>
  ({ email: new PreviewEmailProvider(), publicBaseUrl: cfg.publicBaseUrl, hmacSecret: cfg.hmacSecret });

export type ConsentPurpose = 'service' | 'safety_recall' | 'marketing';
export type ConsentState = Partial<Record<ConsentPurpose, 'granted' | 'revoked'>>;

export async function latestConsents(db: Db, tenantId: string, customerId: string): Promise<ConsentState> {
  const rows = await all<{ purpose: ConsentPurpose; consent_type: 'granted' | 'revoked' }>(db,
    `SELECT DISTINCT ON (purpose) purpose, consent_type FROM consents
     WHERE tenant_id = ? AND customer_id = ? ORDER BY purpose, captured_at DESC, seq DESC`, tenantId, customerId);
  const out: ConsentState = {};
  for (const r of rows) out[r.purpose] = r.consent_type;
  return out;
}

export async function recordConsent(db: Db, tenantId: string, customerId: string, purpose: ConsentPurpose, type: 'granted' | 'revoked', source: string, disclosureVersion = 'v1'): Promise<void> {
  await run(db, `INSERT INTO consents (id, tenant_id, customer_id, purpose, consent_type, source, disclosure_version, captured_at) VALUES (?,?,?,?,?,?,?,?)`,
    randomUUID(), tenantId, customerId, purpose, type, source, disclosureVersion, clock.iso());
  await audit(db, tenantId, `consent:${source}`, 'consent.change', customerId, { purpose, type });
}

/** Opt-out (STOP keyword or email unsubscribe): marketing and service messages stop. Safety notices continue. */
export async function applyOptOut(db: Db, tenantId: string, customerId: string, source: 'keyword_stop' | 'email_unsubscribe'): Promise<void> {
  await recordConsent(db, tenantId, customerId, 'marketing', 'revoked', source);
  await recordConsent(db, tenantId, customerId, 'service', 'revoked', source);
}

/** @deprecated use applyOptOut */
export const applyStop = (db: Db, tenantId: string, customerId: string) => applyOptOut(db, tenantId, customerId, 'keyword_stop');

export interface EnqueueInput {
  tenantId: string;
  rooftopId: string;
  customerId: string;
  ownershipId: string | null;
  opportunityId: string | null;
  purpose: string; // service | safety_recall | marketing:<cat>
  body: string;
  /** Email subject and in-app title. Derived from the purpose when omitted. */
  subject?: string;
  /** Hold until this instant (quiet hours). Omitted or null: send on the next dispatch. */
  sendAfter?: Date | null;
}

export class ConsentError extends Error {}

/** Fail-closed consent check per purpose. */
export function assertConsent(consents: ConsentState, purpose: string): void {
  const ok =
    purpose === 'safety_recall' ? consents.safety_recall === 'granted' || consents.service === 'granted'
      : purpose === 'service' ? consents.service === 'granted'
        : purpose.startsWith('marketing:') ? consents.marketing === 'granted'
          : false;
  if (!ok) throw new ConsentError(`no valid consent for purpose ${purpose}`);
}

export async function enqueueOutbound(db: Db, input: EnqueueInput): Promise<string> {
  assertConsent(await latestConsents(db, input.tenantId, input.customerId), input.purpose);
  const id = randomUUID();
  await run(db, `INSERT INTO messages (id, tenant_id, rooftop_id, customer_id, ownership_id, opportunity_id, direction, purpose, subject, body, status, channel, created_at, send_after)
    VALUES (?,?,?,?,?,?,'out',?,?,?,'queued','email',?,?)`,
    id, input.tenantId, input.rooftopId, input.customerId, input.ownershipId, input.opportunityId, input.purpose,
    input.subject ?? null, input.body, clock.iso(), input.sendAfter ? input.sendAfter.toISOString() : null);
  return id;
}

/* ---------- subjects and calls to action ---------- */

const SUBJECTS: Record<'en' | 'es', Record<string, string>> = {
  en: {
    D2_RECALL: 'Important safety recall for your {vehicle}', D1: 'Your {vehicle} is due for service', D1_WINBACK: 'We miss you at {dealer}',
    D2_FOLLOWUP: 'Follow-up on your last visit', D4: 'Your factory warranty is ending soon', D5: 'Your insurance renewal is coming up',
    D6: 'Your loan is maturing: trade-in options', D7: 'How was your visit to {dealer}?', safety_recall: 'Safety notice from {dealer}',
    D0_WELCOME: 'Welcome to {dealer}: your Digital Garage is ready', D6_EQUITY: 'Your {vehicle} is near its best trade-in window',
    service: 'A message from {dealer}', marketing: 'An update from {dealer}',
  },
  es: {
    D2_RECALL: 'Aviso de seguridad importante para su {vehicle}', D1: 'Su {vehicle} necesita servicio', D1_WINBACK: 'Lo extrañamos en {dealer}',
    D2_FOLLOWUP: 'Seguimiento de su última visita', D4: 'Su garantía de fábrica termina pronto', D5: 'Su renovación de seguro se acerca',
    D6: 'Su préstamo vence: opciones de intercambio', D7: '¿Cómo fue su visita a {dealer}?', safety_recall: 'Aviso de seguridad de {dealer}',
    D0_WELCOME: 'Bienvenido a {dealer}: su Garaje Digital está listo', D6_EQUITY: 'Su {vehicle} se acerca a su mejor momento de intercambio',
    service: 'Un mensaje de {dealer}', marketing: 'Novedades de {dealer}',
  },
};

const CTA: Record<'en' | 'es', { book: string; garage: string; recall: string }> = {
  en: { book: 'Book a time', garage: 'Open your Digital Garage', recall: 'Book the free recall repair' },
  es: { book: 'Reservar una cita', garage: 'Abrir su Garaje Digital', recall: 'Reservar la reparación gratuita' },
};

/** Opportunity types whose call to action is booking a service visit. */
const BOOKABLE = new Set(['D1', 'D1_WINBACK', 'D2_FOLLOWUP', 'D2_RECALL']);

export function subjectFor(lang: 'en' | 'es', type: string | null, purpose: string, vars: { vehicle: string; dealer: string }): string {
  const t = SUBJECTS[lang];
  const tpl = (type && t[type]) ?? t[purpose] ?? (purpose.startsWith('marketing') ? t.marketing : t.service);
  return tpl.replace('{vehicle}', vars.vehicle).replace('{dealer}', vars.dealer);
}

/* ---------- dispatch ---------- */

const STALE_SENDING_MS = 10 * 60_000;

type Claimed = {
  id: string; tenant_id: string; customer_id: string; ownership_id: string | null; opportunity_id: string | null; purpose: string;
  subject: string | null; body: string;
};

/** Atomically claims the next sendable message (queued -> sending). */
async function claimNext(db: Db): Promise<Claimed | undefined> {
  return tx(db, async () => {
    const row = await get<Claimed>(db, `SELECT id, tenant_id, customer_id, ownership_id, opportunity_id, purpose, subject, body FROM messages
      WHERE status = 'queued' AND direction = 'out' AND (send_after IS NULL OR send_after <= ?)
      ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, clock.iso());
    if (row) await run(db, `UPDATE messages SET status = 'sending', updated_at = ? WHERE id = ?`, clock.iso(), row.id);
    return row;
  });
}

/**
 * Delivers queued messages whose quiet-hours hold has passed. Safe to run concurrently and to re-run.
 * Returns counts: sent (delivered in-app, plus email when deliverable), blocked (consent withdrawn since queueing),
 * failed (email provider error; the in-app notification is still delivered).
 */
export async function dispatchQueued(db: Db, channel: Channel, limit = 200): Promise<{ sent: number; failed: number; blocked: number }> {
  await run(db, `UPDATE messages SET status = 'queued' WHERE status = 'sending' AND updated_at < ?`, new Date(clock.now().getTime() - STALE_SENDING_MS).toISOString());
  let sent = 0, failed = 0, blocked = 0;
  for (let i = 0; i < limit; i++) {
    const m = await claimNext(db);
    if (!m) break;
    const outcome = await deliver(db, channel, m);
    if (outcome === 'sent') sent++;
    else if (outcome === 'blocked') blocked++;
    else failed++;
  }
  return { sent, failed, blocked };
}

async function deliver(db: Db, channel: Channel, m: Claimed): Promise<'sent' | 'failed' | 'blocked'> {
  const cust = await get<{ full_name: string; email: string | null; language: string }>(db, 'SELECT full_name, email, language FROM customers WHERE id = ?', m.customer_id);
  try {
    assertConsent(await latestConsents(db, m.tenant_id, m.customer_id), m.purpose);
  } catch {
    await run(db, `UPDATE messages SET status = 'blocked', updated_at = ? WHERE id = ?`, clock.iso(), m.id);
    await audit(db, m.tenant_id, 'system:dispatch', 'message.blocked', m.id, { reason: 'consent', purpose: m.purpose });
    return 'blocked';
  }
  const ctx = await get<{ dealer: string; phone: string; vehicle: string | null; type: string | null }>(db,
    `SELECT r.name AS dealer, r.phone, v.year || ' ' || v.make || ' ' || v.model AS vehicle, o.type
     FROM messages msg JOIN rooftops r ON r.id = msg.rooftop_id
     LEFT JOIN ownerships ow ON ow.id = msg.ownership_id LEFT JOIN vehicles v ON v.vin = ow.vin
     LEFT JOIN opportunities o ON o.id = msg.opportunity_id WHERE msg.id = ?`, m.id);
  const lang = cust?.language === 'es' ? 'es' : 'en';
  const safety = m.purpose === 'safety_recall';
  const subject = m.subject ?? subjectFor(lang, ctx?.type ?? null, m.purpose, { vehicle: ctx?.vehicle ?? 'vehicle', dealer: ctx?.dealer ?? 'your dealership' });
  const action = ctx?.type && BOOKABLE.has(ctx.type) ? 'book' : null;

  // In-app notification: always delivered; it is the customer's inbox inside the Digital Garage.
  await run(db, `INSERT INTO notifications (id, tenant_id, customer_id, ownership_id, message_id, kind, title, body, action, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), m.tenant_id, m.customer_id, m.ownership_id, m.id,
    safety ? 'safety' : m.purpose.startsWith('marketing') ? 'offer' : 'service', subject, m.body, action, clock.iso());

  let providerId: string | null = null;
  let emailStatus: 'sent' | 'skipped' | 'failed' = 'skipped';
  let html: string | null = null;
  if (cust) {
    const garage = m.ownership_id ? await createCapabilityLink(db, m.tenant_id, m.ownership_id, EMAIL_LINK_TTL_HOURS) : null;
    const base = channel.publicBaseUrl.replace(/\/$/, '');
    const unsub = unsubscribeToken(channel.hmacSecret, m.tenant_id, m.customer_id);
    const unsubscribeUrl = `${base}/unsubscribe/${unsub}`; // footer link: confirm page
    const oneClickUrl = `${base}/api/unsubscribe/${unsub}`; // List-Unsubscribe-Post target (RFC 8058)
    const ctaUrl = garage ? `${base}/garage/${garage.token}${action === 'book' ? '#book' : ''}` : null;
    const ctaLabel = safety ? CTA[lang].recall : action === 'book' ? CTA[lang].book : CTA[lang].garage;
    const rendered = renderEmail({
      dealer: { name: ctx?.dealer ?? 'Your dealership', phone: ctx?.phone ?? '' }, firstName: cust.full_name.split(' ')[0] ?? '',
      subject, body: m.body, cta: ctaUrl ? { label: ctaLabel, url: ctaUrl } : null, unsubscribeUrl, safety, language: lang,
    });
    // The stored copy (staff preview) never contains the live link token: tokens exist only hashed at rest.
    html = garage ? rendered.html.replaceAll(garage.token, 'link-redacted') : rendered.html;
    if (isDeliverable(cust.email)) {
      try {
        providerId = await channel.email.send({ to: cust.email, subject, html: rendered.html, text: rendered.text, unsubscribeUrl: oneClickUrl });
        emailStatus = 'sent';
      } catch (err) {
        emailStatus = 'failed';
        console.error('[dispatch] email failed:', (err as Error).message);
      }
    }
  }

  await tx(db, async () => {
    await run(db, `UPDATE messages SET status = ?, subject = ?, email_status = ?, email_html = ?, provider_msg_id = ?, sent_at = ?, updated_at = ? WHERE id = ?`,
      emailStatus === 'failed' ? 'failed' : 'sent', subject, emailStatus, html, providerId, clock.iso(), clock.iso(), m.id);
    if (!safety && m.ownership_id) {
      await run(db, `UPDATE ownerships SET unanswered_count = unanswered_count + 1, last_outbound_at = ? WHERE id = ?`, clock.iso(), m.ownership_id);
    }
    await audit(db, m.tenant_id, 'system:dispatch', 'message.sent', m.id, { purpose: m.purpose, email: emailStatus, provider: channel.email.name });
  });
  return emailStatus === 'failed' ? 'failed' : 'sent';
}

/** Non-safety sends to this customer in the last 30 days across the whole tenant (frequency cap scope). */
export async function nonSafetySends(db: Db, tenantId: string, customerId: string, now: Date): Promise<{ count: number; last: Date | null }> {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const row = await get<{ n: number; last: string | null }>(db,
    `SELECT COUNT(*) FILTER (WHERE created_at >= ?) AS n, MAX(created_at) AS last FROM messages
     WHERE tenant_id = ? AND customer_id = ? AND direction = 'out' AND purpose <> 'safety_recall'
       AND status IN ('queued','sending','sent')`, since, tenantId, customerId);
  return { count: Number(row?.n ?? 0), last: row?.last ? new Date(row.last) : null };
}

/* ---------- in-app notifications ---------- */

export interface NotificationRow { id: string; kind: string; title: string; body: string; action: string | null; created_at: string; read_at: string | null }

export async function listNotifications(db: Db, tenantId: string, customerId: string, limit = 30): Promise<{ items: NotificationRow[]; unread: number }> {
  const items = await all<NotificationRow>(db, `SELECT id, kind, title, body, action, created_at, read_at FROM notifications
    WHERE tenant_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT ?`, tenantId, customerId, limit);
  const unread = (await get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM notifications WHERE tenant_id = ? AND customer_id = ? AND read_at IS NULL', tenantId, customerId))?.n ?? 0;
  return { items, unread };
}

export async function markNotificationsRead(db: Db, tenantId: string, customerId: string, ids: string[] | 'all'): Promise<number> {
  return ids === 'all'
    ? run(db, 'UPDATE notifications SET read_at = ? WHERE tenant_id = ? AND customer_id = ? AND read_at IS NULL', clock.iso(), tenantId, customerId)
    : run(db, 'UPDATE notifications SET read_at = ? WHERE tenant_id = ? AND customer_id = ? AND read_at IS NULL AND id = ANY(?)', clock.iso(), tenantId, customerId, ids);
}
