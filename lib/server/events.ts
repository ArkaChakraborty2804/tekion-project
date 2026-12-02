/**
 * Durable event log = inbox + outbox for the MVP (HLD 03 §3 "transactional outbox").
 * Events are written in the same transaction as the state they describe, then drained by pump().
 * At-least-once with idempotent consumers: duplicate (source, source_event_id) inserts are ignored.
 */
import { randomUUID } from 'node:crypto';
import { all, get, run, tx, type Db } from './db.ts';
import { clock } from './clock.ts';

export interface NewEvent {
  tenantId: string;
  source: string;
  sourceEventId: string;
  type: string;
  vin?: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface EventRow {
  id: string;
  tenant_id: string;
  source: string;
  source_event_id: string;
  type: string;
  vin: string | null;
  payload: string;
  occurred_at: string;
  attempts: number;
}

/** DMS ro.closed payload (docs/CONTRACT.md). technician_story is optional; it feeds the closed-loop learning index. */
export interface RoClosedPayload {
  ro_id?: string;
  rooftop_id?: string;
  vin: string;
  make?: string;
  model?: string;
  year?: number;
  odometer?: number;
  closed_at: string;
  csat?: number | null;
  customer_party_id: string;
  customer?: { name: string; phone?: string; email?: string; language?: string; tz?: string };
  declined?: Array<{ item: string }>;
  /** Recall campaigns repaired on this visit; they close the matching open recall findings. */
  recalls_completed?: string[];
  technician_story?: {
    customer_complaint: string;
    ai_predicted_service?: string;
    technician_diagnosis: string;
    technician_action: string;
    override_occurred: boolean;
    labor_code: string;
  } | null;
}

export const MAX_ATTEMPTS = 3;

/** Returns the new event id, or null when the event was already seen (idempotent). */
export async function appendEvent(db: Db, ev: NewEvent): Promise<string | null> {
  const id = randomUUID();
  const changes = await run(
    db,
    `INSERT INTO events (id, tenant_id, source, source_event_id, type, vin, payload, occurred_at, received_at)
     VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    id, ev.tenantId, ev.source, ev.sourceEventId, ev.type, ev.vin ?? null, JSON.stringify(ev.payload), ev.occurredAt, clock.iso(),
  );
  return changes === 1 ? id : null;
}

/**
 * Drains pending events in occurred_at order. Each event is claimed with FOR UPDATE SKIP LOCKED and handled in its
 * own transaction, so several workers (or servers) can drain the inbox without processing an event twice, and a
 * failure rolls back that event only. After MAX_ATTEMPTS the event is marked dead (dead-letter).
 * Returns the tenants that had events processed, so callers can push live updates.
 */
export async function pump(db: Db, handle: (ev: EventRow) => Promise<void>, limit = 200): Promise<{ processed: number; dead: number; tenants: string[] }> {
  let processed = 0;
  let dead = 0;
  const tenants = new Set<string>();
  const failedThisRun: string[] = [];
  for (let i = 0; i < limit; i++) {
    let row: EventRow | undefined;
    try {
      const handled = await tx(db, async () => {
        row = await get<EventRow>(db, `SELECT * FROM events WHERE status = 'pending' AND NOT (id = ANY(?))
          ORDER BY occurred_at ASC, received_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`, failedThisRun);
        if (!row) return false;
        await handle(row);
        await run(db, `UPDATE events SET status = 'done', processed_at = ?, attempts = attempts + 1 WHERE id = ?`, clock.iso(), row.id);
        return true;
      });
      if (!handled) break;
      processed++;
      tenants.add(row!.tenant_id);
    } catch (err) {
      if (!row) throw err;
      const attempts = row.attempts + 1;
      const status = attempts >= MAX_ATTEMPTS ? 'dead' : 'pending';
      await run(db, `UPDATE events SET status = ?, attempts = ?, last_error = ? WHERE id = ?`, status, attempts, String((err as Error).message ?? err).slice(0, 500), row.id);
      failedThisRun.push(row.id);
      if (status === 'dead') dead++;
    }
  }
  return { processed, dead, tenants: [...tenants] };
}

export async function eventStats(db: Db, tenantId: string): Promise<{ pending: number; dead: number; done: number }> {
  const rows = await all<{ status: string; n: number }>(db, 'SELECT status, COUNT(*) AS n FROM events WHERE tenant_id = ? GROUP BY status', tenantId);
  const out = { pending: 0, dead: 0, done: 0 };
  for (const r of rows) if (r.status in out) out[r.status as keyof typeof out] = Number(r.n);
  return out;
}

export function retryDead(db: Db, tenantId: string): Promise<number> {
  return run(db, `UPDATE events SET status = 'pending', attempts = 0 WHERE tenant_id = ? AND status = 'dead'`, tenantId);
}

export const eventExists = async (db: Db, source: string, sourceEventId: string): Promise<boolean> =>
  Boolean(await get(db, 'SELECT 1 FROM events WHERE source = ? AND source_event_id = ?', source, sourceEventId));
