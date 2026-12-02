import { randomUUID } from 'node:crypto';
import { config } from '@/lib/config';
import { verifySignature } from '@/lib/contract';
import { now, one, query } from '@/lib/db';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/**
 * Write-back from TekOrbit (docs/CONTRACT.md): appointments it booked land in this DMS's appointment book.
 * Signed with DMS_WRITEBACK_SECRET; idempotent on the booking id. Returns the DMS appointment id.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 50_000) return json(413, { error: 'too large' });
  if (!verifySignature(config.writebackSecret, req.headers.get('x-tekorbit-timestamp') ?? '', raw, req.headers.get('x-tekorbit-signature') ?? '')) {
    await query(`INSERT INTO webhook_log (direction, kind, label, status_code, created_at) VALUES ('in','writeback','Rejected: bad or stale signature',401,?)`, now());
    return json(401, { error: 'bad signature' });
  }
  const job = JSON.parse(raw) as { id: string; kind: string; ref_id: string; data: Record<string, unknown> };
  const d = job.data;
  let dmsId: string | null = null;
  if (job.kind === 'appointment.created') {
    const existing = await one<{ dms_id: string }>('SELECT dms_id FROM appointments WHERE booking_id = ?', String(d.booking_id));
    dmsId = existing?.dms_id ?? `APT-${randomUUID().slice(0, 8).toUpperCase()}`;
    if (!existing) {
      await query(`INSERT INTO appointments (booking_id, dms_id, vin, rooftop_id, starts_at, ends_at, bay, services, status, received_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,'booked',?,?)`, String(d.booking_id), dmsId, String(d.vin), String(d.rooftop_id), String(d.starts_at), String(d.ends_at),
        Number(d.bay), JSON.stringify(d.services ?? []), now(), now());
    }
  } else if (job.kind === 'appointment.cancelled') {
    await query(`UPDATE appointments SET status = 'cancelled', updated_at = ? WHERE booking_id = ?`, now(), String(d.booking_id));
    dmsId = (await one<{ dms_id: string }>('SELECT dms_id FROM appointments WHERE booking_id = ?', String(d.booking_id)))?.dms_id ?? null;
  } else {
    return json(422, { error: `unsupported kind ${job.kind}` });
  }
  await query(`INSERT INTO webhook_log (direction, kind, event_id, label, status_code, response, created_at) VALUES ('in',?,?,?,200,?,?)`,
    job.kind, job.id, `TekOrbit ${job.kind === 'appointment.created' ? 'booked' : 'cancelled'} bay ${d.bay ?? ''} ${String(d.starts_at ?? '')}`.trim(), dmsId ?? '', now());
  return json(200, { ok: true, dms_id: dmsId });
}
