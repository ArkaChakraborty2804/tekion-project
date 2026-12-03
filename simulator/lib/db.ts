/**
 * The simulator's own database (schema `dms`). It is a separate system from TekOrbit: the two only talk over signed
 * HTTP (webhooks out, write-back in). DATABASE_URL points at the `mock_dms` Neon database; without it an embedded
 * Postgres (PGlite) under .data/ is used for local development.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

pg.types.setTypeParser(20, (v) => Number(v));

type Param = string | number | boolean | null | undefined;

const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS dms;
SET search_path TO dms;
CREATE TABLE IF NOT EXISTS customers (
  party_id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, phone TEXT, language TEXT NOT NULL DEFAULT 'en',
  tz TEXT NOT NULL, rooftop_id TEXT NOT NULL, marketing_consent BOOLEAN NOT NULL DEFAULT true, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vehicles (
  vin TEXT PRIMARY KEY, make TEXT NOT NULL, model TEXT NOT NULL, year INTEGER NOT NULL, odometer INTEGER NOT NULL,
  odometer_at TEXT NOT NULL, owner_party_id TEXT REFERENCES customers(party_id), rooftop_id TEXT NOT NULL, sold_at TEXT NOT NULL,
  warranty_end_date TEXT, loan_end_date TEXT, insurance_renewal_date TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended'))
);
CREATE TABLE IF NOT EXISTS repair_orders (
  ro_id TEXT PRIMARY KEY, vin TEXT NOT NULL REFERENCES vehicles(vin), party_id TEXT NOT NULL, rooftop_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed')), complaint TEXT NOT NULL DEFAULT '', opened_at TEXT NOT NULL,
  closed_at TEXT, odometer INTEGER, csat INTEGER, declined TEXT NOT NULL DEFAULT '[]', story TEXT, recalls_completed TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS recalls (
  campaign TEXT PRIMARY KEY, component TEXT NOT NULL, summary TEXT NOT NULL, remedy TEXT NOT NULL, vins TEXT NOT NULL, issued_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS appointments (
  booking_id TEXT PRIMARY KEY, dms_id TEXT NOT NULL UNIQUE, vin TEXT NOT NULL, rooftop_id TEXT NOT NULL, starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL, bay INTEGER NOT NULL, services TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('booked','cancelled')), received_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_log (
  id BIGSERIAL PRIMARY KEY, direction TEXT NOT NULL CHECK (direction IN ('out','in')), kind TEXT NOT NULL, event_id TEXT,
  label TEXT NOT NULL DEFAULT '', status_code INTEGER, response TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** DEMO_DATA_VERSION: when it differs from the stored marker, the DMS data is wiped once (TekOrbit reseeds in step). */
async function resetIfVersionChanged(pool: pg.Pool): Promise<void> {
  const want = process.env.DEMO_DATA_VERSION?.trim();
  if (!want) return;
  const have = (await pool.query<{ value: string }>(`SELECT value FROM dms.meta WHERE key = 'demo_data_version'`)).rows[0]?.value;
  if (have === want) return;
  await pool.query('TRUNCATE dms.appointments, dms.repair_orders, dms.recalls, dms.webhook_log, dms.vehicles, dms.customers');
  await pool.query(`INSERT INTO dms.meta (key, value) VALUES ('demo_data_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [want]);
  console.log(`[db] demo data reset to version ${want}`);
}

async function open(): Promise<pg.Pool> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url && process.env.DEMO_PUBLIC === '1') throw new Error('DEMO_PUBLIC=1 requires DATABASE_URL (the mock_dms Postgres database).');
  let pool: pg.Pool;
  if (url) {
    pool = new pg.Pool({ connectionString: url, max: 3 });
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const { createPgConfig } = await import('@electric-sql/pglite/node-postgres');
    const dir = join(process.cwd(), '.data', 'pglite');
    mkdirSync(dir, { recursive: true });
    pool = new pg.Pool(createPgConfig(new PGlite({ dataDir: dir })) as unknown as pg.PoolConfig);
  }
  pool.on('connect', (c) => { void c.query('SET search_path TO dms'); });
  pool.on('error', (err) => console.error('[db]', err.message));
  await pool.query(SCHEMA);
  await resetIfVersionChanged(pool);
  return pool;
}

// One pool per process, shared across Next.js module reloads in dev. A failed open is retried on the next query.
const g = globalThis as unknown as { __dmsDb?: Promise<pg.Pool> };
function pool(): Promise<pg.Pool> {
  g.__dmsDb ??= open().catch((err) => { g.__dmsDb = undefined; throw err; });
  return g.__dmsDb;
}

const toPg = (sql: string) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };

export async function query<T extends pg.QueryResultRow = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]> {
  return (await (await pool()).query<T>(toPg(sql), params.map((p) => (p === undefined ? null : p)))).rows;
}

export async function one<T extends pg.QueryResultRow = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T | undefined> {
  return (await query<T>(sql, ...params))[0];
}

export const now = () => new Date().toISOString();
