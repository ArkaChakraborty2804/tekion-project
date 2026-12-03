/**
 * Inbound customer messages from the reply page and the Digital Garage. The caller has already identified the
 * customer (capability link), so there is no phone or address matching. Order of operations:
 *  1. Customer comes from the link; unknown customers are rejected.
 *  2. Dedupe on provider message id (messages UNIQUE(provider_msg_id, direction)).
 *  3. STOP is applied synchronously with no model call.
 *  4. Safety keywords open a P1 safety case and send the fixed "don't drive" template. No model can clear them.
 *  5. Other intents are classified (rules first, then the Gemini model) and turned into state changes
 *     plus a case or reply. Problem and safety reports also get a background diagnostic hypothesis from technician
 *     precedents (feedback.ts) for the advisor; the customer never sees it.
 */
import { randomUUID } from 'node:crypto';
import { get, all, run, tx } from './db.ts';
import { clock, DAY_MS } from './clock.ts';
import { audit } from './audit.ts';
import { classifyReply, makeGateway, redactPII, type Classification, type GatewayDeps } from './ai.ts';
import { background } from './background.ts';
import { diagnoseComplaint } from './feedback.ts';
import { applyOptOut, enqueueOutbound } from './channel.ts';
import { kick } from './workers.ts';
import { caseFor, type Ctx } from './engine.ts';

export type InboundOutcome =
  | { status: 'duplicate' }
  | { status: 'unmatched' }
  | { status: 'processed'; intent: Classification['intent']; safety: boolean; caseId: string | null; reply: string | null };

export interface InboundInput {
  tenantId: string;
  customerId: string;
  body: string;
  /** Idempotency key for this message (retries of the same submission are ignored). */
  providerMsgId: string;
  source: 'reply_page' | 'garage' | 'dev_sim';
}

const SAFETY_TEMPLATE: Record<'en' | 'es', () => string> = {
  en: () => 'Please do not drive the vehicle. Your dealer has been alerted as urgent and will reply by email and in your Digital Garage. If this is an emergency, call 911.',
  es: () => 'Por favor no conduzca el vehículo. Su concesionario fue alertado como urgente y le responderá por correo y en su Garaje Digital. Si es una emergencia, llame al 911.',
};

const ACK: Record<'en' | 'es', Record<string, string>> = {
  en: {
    snooze: 'Got it, we will pause reminders for now.',
    sold: 'Thanks for letting us know. Our team will confirm by email.',
    problem: 'Thanks. A service advisor will look into this and reply by email.',
    booking: 'Thanks. You can pick a time in your Digital Garage, or an advisor will reply by email.',
    off_topic: 'I can help with your car: service, bookings, recalls and questions about your vehicle.',
    review: 'Thank you for your feedback!',
    question: 'Thanks. A team member will reply shortly.',
    help: 'You can pause reminders, unsubscribe from the link in any email, or ask us anything here.',
  },
  es: {
    snooze: 'Entendido, pausaremos los recordatorios por ahora.',
    sold: 'Gracias por avisarnos. Nuestro equipo lo confirmará por correo.',
    problem: 'Gracias. Un asesor de servicio lo revisará y le responderá por correo.',
    booking: 'Gracias. Puede elegir un horario en su Garaje Digital, o un asesor le responderá por correo.',
    off_topic: 'Puedo ayudarle con su auto: servicio, citas, retiros de seguridad y preguntas sobre su vehículo.',
    review: '¡Gracias por sus comentarios!',
    question: 'Gracias. Un miembro del equipo le responderá pronto.',
    help: 'Puede pausar recordatorios, cancelar desde el enlace de cualquier correo o preguntarnos aquí.',
  },
};

const langOf = (l: string): 'en' | 'es' => (l === 'es' ? 'es' : 'en');

export async function handleInbound(ctx: Ctx, input: InboundInput, gatewayIn?: GatewayDeps): Promise<InboundOutcome> {
  const { db } = ctx;
  const gateway = gatewayIn ?? makeGateway(db, ctx.ai, input.tenantId);
  const cust = await get<{ id: string; rooftop_id: string; language: string }>(db,
    'SELECT id, rooftop_id, language FROM customers WHERE tenant_id = ? AND id = ?', input.tenantId, input.customerId);
  if (!cust) {
    await audit(db, input.tenantId, 'system:inbound', 'inbound.unmatched', input.providerMsgId, { source: input.source });
    return { status: 'unmatched' };
  }

  // Classification may call a model, so it runs outside the write transaction.
  const cls = await classifyReply(input.body, gateway);
  const stored = redactPII(input.body).slice(0, 2000);

  const outcome = await tx(db, async () => {
    const inserted = await run(db, `INSERT INTO messages (id, tenant_id, rooftop_id, customer_id, ownership_id, opportunity_id, direction, purpose, body, status, intent, provider_msg_id, channel, created_at)
      VALUES (?,?,?,?,NULL,NULL,'in','inbound',?,'received',?,?,?,?) ON CONFLICT DO NOTHING`,
      randomUUID(), input.tenantId, cust.rooftop_id, cust.id, stored, cls.safety ? 'safety' : cls.intent, input.providerMsgId, 'web', clock.iso());
    if (inserted === 0) return { status: 'duplicate' as const };

    const own = await get<{ id: string; state: string; rooftop_id: string }>(db,
      `SELECT id, state, rooftop_id FROM ownerships WHERE customer_id = ? AND state IN ('active','snoozed','possibly_sold','dormant')
       ORDER BY started_at DESC LIMIT 1`, cust.id);
    const lang = langOf(cust.language);
    const rooftop = await get<{ phone: string; name: string }>(db, 'SELECT phone, name FROM rooftops WHERE id = ?', cust.rooftop_id);
    const ownId = own?.id ?? null;

    // A reply from the customer resets the non-responder counter (HLD 01 §3).
    if (ownId) await run(db, `UPDATE ownerships SET unanswered_count = 0, updated_at = ? WHERE id = ?`, clock.iso(), ownId);

    // Reply page and Garage answer inline: no email for every message the customer types.
    const interactive = input.source === 'reply_page' || input.source === 'garage';
    const reply = async (text: string, purpose: string) => {
      if (interactive) return null;
      try {
        return await enqueueOutbound(db, {
          tenantId: input.tenantId, rooftopId: cust.rooftop_id, customerId: cust.id, ownershipId: ownId, opportunityId: null, purpose, body: text,
        });
      } catch {
        return null; // no valid consent for this purpose: the case below still reaches staff
      }
    };

    // 1. STOP: no model, no reply to marketing; applied first.
    if (cls.intent === 'stop') {
      await applyOptOut(db, input.tenantId, cust.id, 'keyword_stop');
      await audit(db, input.tenantId, 'system:inbound', 'consent.stop', cust.id, { source: input.source });
      return { status: 'processed' as const, intent: 'stop' as const, safety: false, caseId: null, reply: null };
    }

    // 2. Safety: P1 case, fixed template, advisor alert. Not gated by the model.
    if (cls.safety) {
      const caseId = await caseFor(ctx, input.tenantId, cust.rooftop_id, ownId, cust.id, 'safety', 'P1',
        'Possible safety concern in customer reply', `Customer said: "${stored}"`);
      await reply(SAFETY_TEMPLATE[lang](), 'safety_recall');
      await audit(db, input.tenantId, 'system:inbound', 'safety.flagged', caseId, { reasons: cls.safetyReasons });
      return { status: 'processed' as const, intent: cls.intent, safety: true, caseId, reply: SAFETY_TEMPLATE[lang]() };
    }

    const replyText = ACK[lang][cls.intent] ?? ACK[lang].question;
    let caseId: string | null = null;

    switch (cls.intent) {
      case 'help':
        await reply(ACK[lang].help, 'service');
        break;
      case 'snooze': {
        const months = cls.entities.snoozeMonths ?? 3;
        if (ownId) {
          const until = new Date(clock.now().getTime() + months * 30 * DAY_MS).toISOString();
          await run(db, `UPDATE ownerships SET state = 'snoozed', snooze_until = ?, updated_at = ?, version = version + 1 WHERE id = ? AND state IN ('active','dormant')`,
            until, clock.iso(), ownId);
        }
        await reply(replyText, 'service');
        break;
      }
      case 'sold': {
        if (ownId) {
          await run(db, `UPDATE ownerships SET state = 'possibly_sold', updated_at = ?, version = version + 1 WHERE id = ? AND state IN ('active','snoozed','dormant')`, clock.iso(), ownId);
        }
        caseId = await caseFor(ctx, input.tenantId, cust.rooftop_id, ownId, cust.id, 'callback', 'P2',
          'Customer says they sold or no longer own the vehicle', 'Confirm ownership before any further outreach.');
        await reply(replyText, 'service');
        break;
      }
      case 'problem':
        caseId = await caseFor(ctx, input.tenantId, cust.rooftop_id, ownId, cust.id, 'problem', 'P2', 'Customer reported a vehicle problem', `Customer said: "${stored}"`);
        await reply(replyText, 'service');
        break;
      case 'booking':
        caseId = await caseFor(ctx, input.tenantId, cust.rooftop_id, ownId, cust.id, 'callback', 'P2', 'Customer wants to book', `Customer said: "${stored}"`);
        await reply(replyText, 'service');
        break;
      case 'review': {
        const csat = /\b([1-5])\b/.exec(input.body);
        if (csat && ownId) await run(db, `UPDATE ownerships SET last_ro_csat = ? WHERE id = ?`, Number(csat[1]), ownId);
        await reply(replyText, 'service');
        break;
      }
      case 'off_topic':
        // Not about the car or the dealership: a friendly redirect, and no work for staff.
        break;
      default:
        caseId = await caseFor(ctx, input.tenantId, cust.rooftop_id, ownId, cust.id, 'question', 'P3', 'Customer message needs a reply', `Customer said: "${stored}"`);
        await reply(replyText, 'service');
    }
    await audit(db, input.tenantId, 'system:inbound', 'inbound.processed', cust.id, { intent: cls.intent, source: cls.source, fallback: cls.fallbackUsed });
    return { status: 'processed' as const, intent: cls.intent, safety: false, caseId, reply: replyText };
  });
  // Outbound replies are queued in the transaction above and sent after commit.
  if (outcome.status === 'processed') {
    kick('dispatch');
    if (outcome.caseId && (outcome.safety || outcome.intent === 'problem')) {
      const caseId = outcome.caseId;
      background('diagnose_inbound', () => diagnoseComplaint(ctx, gateway, { tenantId: input.tenantId, caseId, complaint: input.body, kind: 'text' }));
    }
  }
  return outcome;
}

/** Thin helper for the reply page and tests: staff-visible thread for a customer. */
export function threadFor(ctxDb: Ctx['db'], tenantId: string, customerId: string) {
  return all<{ id: string; direction: string; purpose: string; body: string; status: string; created_at: string }>(ctxDb,
    `SELECT id, direction, purpose, body, status, created_at FROM messages WHERE tenant_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 100`,
    tenantId, customerId);
}
