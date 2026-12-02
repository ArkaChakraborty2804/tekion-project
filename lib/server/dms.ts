/**
 * DMS write-back: delivers dms_outbox jobs (appointments, ownership updates) to the dealer's DMS.
 *
 * The real Tekion write-back API is not public, so the target is configurable: DMS_WRITEBACK_URL points at the
 * Mock Tekion DMS in the demo. Requests are signed exactly like inbound webhooks (HMAC-SHA256 over
 * "timestamp.body", headers X-TekOrbit-Timestamp / X-TekOrbit-Signature) with DMS_WRITEBACK_SECRET.
 * Each job is claimed with SKIP LOCKED, retried with exponential backoff, and marked dead after MAX_ATTEMPTS.
 * With no URL configured, jobs simply stay pending until one is.
 */
import { get, run, tx, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';
import { signBody } from './tekion.ts';

export interface DmsConfig { url: string; secret: string }

const MAX_ATTEMPTS = 6;
const TIMEOUT_MS = 10_000;

type Job = { id: string; tenant_id: string; kind: string; ref_id: string; payload: string; attempts: number };

async function claim(db: Db): Promise<Job | undefined> {
  return tx(db, async () => {
    const job = await get<Job>(db, `SELECT id, tenant_id, kind, ref_id, payload, attempts FROM dms_outbox
      WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, clock.iso());
    // Lease the job for a minute so a crash mid-request makes it retryable, not lost.
    if (job) await run(db, 'UPDATE dms_outbox SET next_attempt_at = ? WHERE id = ?', new Date(clock.now().getTime() + 60_000).toISOString(), job.id);
    return job;
  });
}

export async function deliverWritebacks(db: Db, cfg: DmsConfig, fetchImpl: typeof fetch = fetch, limit = 50): Promise<{ sent: number; failed: number }> {
  if (!cfg.url) return { sent: 0, failed: 0 };
  let sent = 0, failed = 0;
  for (let i = 0; i < limit; i++) {
    const job = await claim(db);
    if (!job) break;
    const raw = JSON.stringify({ id: job.id, tenant_id: job.tenant_id, kind: job.kind, ref_id: job.ref_id, data: JSON.parse(job.payload) });
    const ts = String(Math.floor(Date.now() / 1000));
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      const res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/api/tekorbit/writeback`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-tekorbit-timestamp': ts, 'x-tekorbit-signature': signBody(cfg.secret, ts, raw) },
        body: raw,
      }).finally(() => clearTimeout(timer));
      if (!res.ok) throw new Error(`dms responded ${res.status}`);
      const body = (await res.json().catch(() => ({}))) as { dms_id?: string };
      await tx(db, async () => {
        await run(db, `UPDATE dms_outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?`, clock.iso(), job.id);
        if (job.kind.startsWith('appointment.')) {
          await run(db, `UPDATE bookings SET dms_status = 'synced', dms_appointment_id = COALESCE(?, dms_appointment_id), updated_at = ? WHERE id = ?`,
            body.dms_id ?? null, clock.iso(), job.ref_id);
        }
        await audit(db, job.tenant_id, 'system:dms', 'dms.writeback', job.ref_id, { kind: job.kind, dmsId: body.dms_id ?? null });
      });
      sent++;
    } catch (err) {
      const attempts = job.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      const backoffMs = Math.min(2 ** attempts * 30_000, 3600_000);
      await run(db, `UPDATE dms_outbox SET attempts = ?, status = ?, last_error = ?, next_attempt_at = ? WHERE id = ?`,
        attempts, dead ? 'dead' : 'pending', (err as Error).message.slice(0, 300), new Date(clock.now().getTime() + backoffMs).toISOString(), job.id);
      if (dead && job.kind.startsWith('appointment.')) await run(db, `UPDATE bookings SET dms_status = 'failed' WHERE id = ?`, job.ref_id);
      failed++;
    }
  }
  return { sent, failed };
}
