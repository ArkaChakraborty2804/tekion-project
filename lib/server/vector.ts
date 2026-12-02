/**
 * Vector store on pgvector (schema `knowledge`).
 *
 * Each row is one embedded passage, keyed by (tenant, collection, embedding model, id). Vectors from different
 * embedding models are never compared: every query filters on the model. Similarity is cosine, served by an HNSW
 * index. Optional make / model / year columns let callers restrict retrieval to passages about one vehicle.
 */
import { all, get, run, toVector, type Db } from './db.ts';
import { clock } from './clock.ts';
import { EMBED_DIM } from './schema.ts';

export interface VehicleTag { make?: string | null; vehicleModel?: string | null; year?: number | null }

export interface VectorEntry<M = Record<string, unknown>> extends VehicleTag {
  id: string;
  text: string;
  embedding: number[];
  metadata: M;
}

export interface VectorHit<M = Record<string, unknown>> { id: string; text: string; metadata: M; similarity: number }

export interface StoreKey { tenantId: string; collection: string; model: string }

export async function upsertVector<M>(db: Db, key: StoreKey, e: VectorEntry<M>): Promise<void> {
  if (e.embedding.length !== EMBED_DIM) throw new Error(`embedding has ${e.embedding.length} dimensions, store expects ${EMBED_DIM}`);
  await run(db, `INSERT INTO vector_entries (id, tenant_id, collection, model, text, embedding, metadata, make, vehicle_model, year, created_at)
    VALUES (?,?,?,?,?,?::vector,?,?,?,?,?)
    ON CONFLICT (tenant_id, collection, model, id) DO UPDATE SET text = EXCLUDED.text, embedding = EXCLUDED.embedding,
      metadata = EXCLUDED.metadata, make = EXCLUDED.make, vehicle_model = EXCLUDED.vehicle_model, year = EXCLUDED.year`,
    e.id, key.tenantId, key.collection, key.model, e.text, toVector(e.embedding), JSON.stringify(e.metadata),
    e.make ?? null, e.vehicleModel ?? null, e.year ?? null, clock.iso());
}

export async function deleteVectors(db: Db, key: StoreKey, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  return run(db, 'DELETE FROM vector_entries WHERE tenant_id = ? AND collection = ? AND model = ? AND id = ANY(?)',
    key.tenantId, key.collection, key.model, ids);
}

export async function countVectors(db: Db, key: StoreKey): Promise<number> {
  const r = await get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM vector_entries WHERE tenant_id = ? AND collection = ? AND model = ?',
    key.tenantId, key.collection, key.model);
  return r?.n ?? 0;
}

/**
 * Top-K nearest passages by cosine similarity. A vehicle filter keeps only passages tagged for that vehicle;
 * untagged (generic) passages are included when `includeGeneric` is set.
 */
export async function searchVectors<M>(db: Db, key: StoreKey, query: number[], opts: { topK?: number; vehicle?: VehicleTag; includeGeneric?: boolean } = {}): Promise<VectorHit<M>[]> {
  if (query.length !== EMBED_DIM) return [];
  const where = ['tenant_id = ?', 'collection = ?', 'model = ?'];
  const params: Array<string | number | null> = [key.tenantId, key.collection, key.model];
  const v = opts.vehicle;
  if (v) {
    const parts: string[] = [];
    const vp: Array<string | number> = [];
    if (v.make) { parts.push('make = ?'); vp.push(v.make); }
    if (v.vehicleModel) { parts.push('vehicle_model = ?'); vp.push(v.vehicleModel); }
    if (v.year) { parts.push('(year IS NULL OR year = ?)'); vp.push(v.year); }
    if (parts.length) {
      where.push(opts.includeGeneric ? `((${parts.join(' AND ')}) OR make IS NULL)` : `(${parts.join(' AND ')})`);
      params.push(...vp);
    }
  }
  const q = toVector(query);
  const rows = await all<{ id: string; text: string; metadata: string; similarity: number }>(db,
    `SELECT id, text, metadata, 1 - (embedding <=> ?::vector) AS similarity FROM vector_entries
     WHERE ${where.join(' AND ')} ORDER BY embedding <=> ?::vector LIMIT ?`,
    q, ...params, q, opts.topK ?? 3);
  return rows.map((r) => ({ id: r.id, text: r.text, metadata: JSON.parse(r.metadata) as M, similarity: Number(r.similarity) }));
}
