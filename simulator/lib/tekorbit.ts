/**
 * Sends signed events to TekOrbit's webhook over HTTP and records every attempt in the webhook log.
 * The security tester uses `mode` to send deliberately bad requests (tampered signature, stale timestamp, replay).
 */
import { randomUUID } from 'node:crypto';
import { config } from './config';
import { signBody, type Envelope, type EventType } from './contract';
import { now, query } from './db';

export type SendMode = 'normal' | 'tampered' | 'stale';

export interface SendResult { status: number; body: string; eventId: string }

export async function sendEvent(type: EventType, data: Record<string, unknown>, opts: { label: string; eventId?: string; occurredAt?: string; mode?: SendMode } = { label: '' }): Promise<SendResult> {
  const eventId = opts.eventId ?? `dms-${randomUUID()}`;
  const env: Envelope = { tenant_id: config.tenantId, event_id: eventId, type, occurred_at: opts.occurredAt ?? now(), data };
  const raw = JSON.stringify(env);
  const ts = String(Math.floor(Date.now() / 1000) - (opts.mode === 'stale' ? 900 : 0));
  const sig = opts.mode === 'tampered' ? signBody('not-the-shared-secret', ts, raw) : signBody(config.webhookSecret, ts, raw);
  let status = 0;
  let body = '';
  try {
    const res = await fetch(`${config.tekorbitUrl}/webhooks/tekion`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-tekion-timestamp': ts, 'x-tekion-signature': sig }, body: raw,
      signal: AbortSignal.timeout(10_000),
    });
    status = res.status;
    body = (await res.text()).slice(0, 300);
  } catch (err) {
    body = `unreachable: ${(err as Error).message}`;
  }
  await query(`INSERT INTO webhook_log (direction, kind, event_id, label, status_code, response, created_at) VALUES ('out',?,?,?,?,?,?)`,
    type, eventId, opts.label, status, body, now());
  return { status, body, eventId };
}
