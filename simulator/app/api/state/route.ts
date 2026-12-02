import { query } from '@/lib/db';
import { json } from '@/lib/http';
import { PRESETS } from '@/lib/actions';
import { CATALOG } from '@/lib/synthetic';
import { config, ROOFTOPS } from '@/lib/config';

export const dynamic = 'force-dynamic';

/** Everything the console shows: fleet, open repair orders, recalls, appointments received, webhook log. */
export async function GET() {
  const [vehicles, repairOrders, recalls, appointments, log] = await Promise.all([
    query(`SELECT v.vin, v.make, v.model, v.year, v.odometer, v.odometer_at, v.rooftop_id, v.sold_at, v.warranty_end_date, v.loan_end_date, v.status,
        c.party_id, c.name, c.email FROM vehicles v JOIN customers c ON c.party_id = v.owner_party_id ORDER BY v.sold_at DESC LIMIT 200`),
    query(`SELECT r.ro_id, r.vin, r.status, r.complaint, r.opened_at, r.closed_at, r.csat, v.make, v.model, v.year
        FROM repair_orders r JOIN vehicles v ON v.vin = r.vin ORDER BY r.opened_at DESC LIMIT 100`),
    query(`SELECT campaign, component, summary, vins, issued_at FROM recalls ORDER BY issued_at DESC`),
    query(`SELECT a.*, v.make, v.model, v.year, c.name FROM appointments a LEFT JOIN vehicles v ON v.vin = a.vin
        LEFT JOIN customers c ON c.party_id = v.owner_party_id ORDER BY a.starts_at`),
    query(`SELECT id, direction, kind, event_id, label, status_code, response, created_at FROM webhook_log ORDER BY id DESC LIMIT 80`),
  ]);
  return json(200, { tekorbitUrl: config.tekorbitUrl, rooftops: ROOFTOPS, catalog: CATALOG, presets: PRESETS, vehicles, repairOrders, recalls, appointments, log });
}
