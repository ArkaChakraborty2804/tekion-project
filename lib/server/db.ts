/**
 * Database access: PostgreSQL through node-postgres.
 *
 * - DATABASE_URL set (Neon or any Postgres): a normal connection pool over TLS.
 * - DATABASE_URL unset: PGlite, an embedded Postgres engine, through its node-postgres adapter. Local dev and tests only.
 *
 * Both paths run the same SQL. Queries are written with `?` placeholders and converted to `$1..$n` here.
 * Transactions use AsyncLocalStorage: inside `tx(db, fn)` every query made with the same `db` runs on the
 * transaction's connection, so callers never pass a client around. Nested `tx` calls join the outer transaction.
 *
 * Schemas: `core` (operational records) and `knowledge` (vector store). search_path is set on every connection,
 * so SQL uses unqualified table names.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { shared } from './shared.ts';
import { MIGRATIONS } from './schema.ts';

// int8 (COUNT, SUM, BIGSERIAL) and numeric come back as strings by default. Values in this app fit a JS number.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

type Param = string | number | boolean | null | undefined | number[] | string[] | Buffer;

export interface Db {
  readonly pool: pg.Pool;
  readonly kind: 'postgres' | 'pglite';
  /** Set for PGlite so close() can shut the engine down. */
  readonly pglite?: PGlite;
}

const SEARCH_PATH = 'SET search_path TO core, knowledge, public';

/** Active transaction client per Db, shared across module copies (see shared.ts). */
const txStore = shared('db.tx', () => new AsyncLocalStorage<{ db: Db; client: pg.PoolClient; afterCommit: Array<() => void> }>());

export interface OpenOptions {
  /** Postgres connection string. Omit to use PGlite. */
  url?: string;
  /** PGlite data directory. Omit (or 'memory://') for an in-memory database. */
  dataDir?: string;
}

export async function openDb(opts: OpenOptions = {}): Promise<Db> {
  let db: Db;
  if (opts.url) {
    const pool = new pg.Pool({ connectionString: opts.url, max: 5, idleTimeoutMillis: 30_000 });
    db = { pool, kind: 'postgres' };
  } else {
    const dataDir = opts.dataDir && opts.dataDir !== 'memory://' ? opts.dataDir : undefined;
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    const pglite = new PGlite({ dataDir, extensions: { vector } });
    const pool = new pg.Pool(createPgConfig(pglite) as unknown as pg.PoolConfig);
    db = { pool, kind: 'pglite', pglite };
  }
  db.pool.on('connect', (client) => { void client.query(SEARCH_PATH); });
  // Idle-client errors (e.g. Neon closing an idle connection) must not crash the process.
  db.pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  await migrate(db);
  return db;
}

export async function closeDb(db: Db): Promise<void> {
  await db.pool.end();
  await db.pglite?.close();
}

/** Applies pending migrations in order, each in its own transaction, under an advisory lock (safe with N servers). */
export async function migrate(db: Db): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7101)');
    await client.query(`CREATE SCHEMA IF NOT EXISTS core; CREATE SCHEMA IF NOT EXISTS knowledge;
      CREATE TABLE IF NOT EXISTS core.schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ v: number | null }>('SELECT MAX(version) AS v FROM core.schema_migrations');
    for (let v = rows[0]?.v ?? 0; v < MIGRATIONS.length; v++) {
      await client.query('BEGIN');
      try {
        await client.query(SEARCH_PATH);
        await client.query(MIGRATIONS[v]);
        await client.query('INSERT INTO core.schema_migrations (version) VALUES ($1)', [v + 1]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${v + 1} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(7101)').catch(() => undefined);
    client.release();
  }
}

/** Drops every table and re-runs the migrations. Used by `npm run seed` to start from a clean demo dataset. */
export async function resetDb(db: Db): Promise<void> {
  await db.pool.query('DROP SCHEMA IF EXISTS core CASCADE; DROP SCHEMA IF EXISTS knowledge CASCADE');
  await migrate(db);
}

/** Runs fn atomically. Every query on `db` inside fn uses the transaction. Nested calls join the outer transaction. */
export async function tx<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const active = txStore.getStore();
  if (active?.db === db) return fn();
  const client = await db.pool.connect();
  const afterCommit: Array<() => void> = [];
  try {
    await client.query('BEGIN');
    const result = await txStore.run({ db, client, afterCommit }, fn);
    await client.query('COMMIT');
    for (const hook of afterCommit) txStore.exit(hook);
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Runs fn after the current transaction commits (dropped on rollback), or right away when there is none. */
export function afterCommit(fn: () => void): void {
  const active = txStore.getStore();
  if (active) active.afterCommit.push(fn);
  else fn();
}

/** Runs fn outside any active transaction (for work that outlives the caller, e.g. background jobs). */
export function outsideTx<T>(fn: () => T): T {
  return txStore.exit(fn);
}

/** Converts `?` placeholders to `$n`, skipping quoted strings and identifiers. */
export function toPg(sql: string): string {
  let out = '';
  let n = 0;
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '?') {
      out += `$${++n}`;
      continue;
    }
    out += ch;
  }
  return out;
}

const norm = (xs: Param[]): unknown[] => xs.map((x) => (x === undefined ? null : x));

async function query<T>(db: Db, sql: string, params: Param[]): Promise<pg.QueryResult<T & pg.QueryResultRow>> {
  const active = txStore.getStore();
  const runner = active?.db === db ? active.client : db.pool;
  return runner.query<T & pg.QueryResultRow>(toPg(sql), norm(params));
}

/** Executes a statement and returns the number of affected rows. */
export async function run(db: Db, sql: string, ...params: Param[]): Promise<number> {
  return (await query(db, sql, params)).rowCount ?? 0;
}

export async function get<T = Record<string, unknown>>(db: Db, sql: string, ...params: Param[]): Promise<T | undefined> {
  return (await query<T>(db, sql, params)).rows[0];
}

export async function all<T = Record<string, unknown>>(db: Db, sql: string, ...params: Param[]): Promise<T[]> {
  return (await query<T>(db, sql, params)).rows;
}

/** Formats a number[] as a pgvector literal for `?::vector` parameters. */
export const toVector = (v: number[]): string => `[${v.join(',')}]`;
