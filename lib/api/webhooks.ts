/** Signed Tekion webhook (HMAC-SHA256 over "timestamp.body", 300 s tolerance, idempotent, rate limited). See docs/CONTRACT.md. */
import { change } from '../server/bus.ts';
import { ingestWebhook } from '../server/tekion.ts';
import { JSON_CAP, json, limiters, peer, readBody, rt, type Handler } from './http.ts';

export const tekionWebhook: Handler = async (req) => {
  const r = rt();
  if (!limiters.webhook.allow(peer(req))) return json(429, { error: 'slow down' });
  const raw = (await readBody(req, JSON_CAP)).toString('utf8');
  const res = await ingestWebhook(r.db, r.cfg.tekionWebhookSecret, raw, {
    timestamp: req.headers.get('x-tekion-timestamp') ?? '', signature: req.headers.get('x-tekion-signature') ?? '',
  });
  if (res.status === 202) {
    change(JSON.parse(raw).tenant_id, 'event');
    return json(202, { accepted: true, duplicate: res.duplicate });
  }
  return json(res.status, { error: res.error });
};
