/**
 * Knowledge base for grounded answers (RAG): owner-manual excerpts, maintenance schedules, service bulletins,
 * recall notes and dealer FAQs.
 *
 *   document -> chunks (short passages, tagged make / model / year range) -> embeddings (pgvector, async worker)
 *   question -> retrieve top passages for THIS vehicle (+ generic dealer FAQs) -> model answers only from them,
 *               citing passage numbers -> every number checked against facts + cited passages -> cited answer
 *
 * Retrieval uses vector similarity when an embedding model is configured and the passages are embedded, and
 * Postgres full-text search otherwise (AI off, or before the first embedding run).
 * Updating a document replaces its chunks and vectors; archiving removes it from retrieval immediately.
 */
import { randomUUID } from 'node:crypto';
import { all, get, run, toVector, tx, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';
import { embedTexts, makeGateway, type GatewayDeps } from './ai.ts';
import { embedModelKey } from './feedback.ts';
import { upsertVector } from './vector.ts';
import { EMBED_DIM } from './schema.ts';
import { kick } from './workers.ts';
import type { ModelProvider } from './providers.ts';

export const KB_COLLECTION = 'kb';
export const SOURCE_TYPES = ['manual', 'schedule', 'bulletin', 'recall', 'faq', 'policy'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export interface KbDocumentInput {
  id?: string;
  title: string;
  sourceType: SourceType;
  /** Null for dealer-wide documents (FAQs, policies) that apply to every vehicle. */
  make: string | null;
  model: string | null;
  yearFrom: number | null;
  yearTo: number | null;
  body: string;
}

export interface Passage {
  id: string; docId: string; title: string; sourceType: SourceType; text: string; make: string | null; model: string | null; score: number;
}

const MAX_CHUNK = 700;

/** Splits on blank lines, then packs paragraphs into passages of at most MAX_CHUNK characters. */
export function chunkText(body: string): string[] {
  const paras = body.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length + 1 > MAX_CHUNK) { out.push(cur); cur = ''; }
    if (p.length > MAX_CHUNK) {
      for (const s of p.match(new RegExp(`.{1,${MAX_CHUNK}}(\\s|$)`, 'g')) ?? [p]) out.push(s.trim());
      continue;
    }
    cur = cur ? `${cur} ${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

/** Creates or replaces a document and its chunks. Embedding happens in the background worker. */
export async function upsertDocument(db: Db, tenantId: string, doc: KbDocumentInput, actor: string): Promise<string> {
  const id = doc.id ?? randomUUID();
  const chunks = chunkText(doc.body);
  await tx(db, async () => {
    const prev = await get<{ version: number }>(db, 'SELECT version FROM documents WHERE id = ? AND tenant_id = ?', id, tenantId);
    if (prev) {
      await run(db, `UPDATE documents SET title = ?, source_type = ?, make = ?, model = ?, year_from = ?, year_to = ?, body = ?, status = 'active',
        version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
        doc.title, doc.sourceType, doc.make, doc.model, doc.yearFrom, doc.yearTo, doc.body, actor, clock.iso(), id);
      await removeChunks(db, tenantId, id);
    } else {
      await run(db, `INSERT INTO documents (id, tenant_id, title, source_type, make, model, year_from, year_to, body, status, version, updated_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'active',1,?,?,?)`,
        id, tenantId, doc.title, doc.sourceType, doc.make, doc.model, doc.yearFrom, doc.yearTo, doc.body, actor, clock.iso(), clock.iso());
    }
    for (const [i, text] of chunks.entries()) {
      await run(db, `INSERT INTO chunks (id, tenant_id, doc_id, idx, text, make, model, year_from, year_to, embed_status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`, `${id}:${i}`, tenantId, id, i, text, doc.make, doc.model, doc.yearFrom, doc.yearTo, clock.iso());
    }
    await audit(db, tenantId, actor, prev ? 'kb.document.updated' : 'kb.document.created', id, { title: doc.title, chunks: chunks.length });
  });
  kick('embed');
  return id;
}

async function removeChunks(db: Db, tenantId: string, docId: string): Promise<void> {
  const ids = (await all<{ id: string }>(db, 'SELECT id FROM chunks WHERE doc_id = ?', docId)).map((c) => c.id);
  if (ids.length) await run(db, 'DELETE FROM vector_entries WHERE tenant_id = ? AND collection = ? AND id = ANY(?)', tenantId, KB_COLLECTION, ids);
  await run(db, 'DELETE FROM chunks WHERE doc_id = ?', docId);
}

export async function archiveDocument(db: Db, tenantId: string, docId: string, actor: string): Promise<boolean> {
  return tx(db, async () => {
    const n = await run(db, `UPDATE documents SET status = 'archived', updated_by = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'active'`, actor, clock.iso(), docId, tenantId);
    if (!n) return false;
    await removeChunks(db, tenantId, docId);
    await audit(db, tenantId, actor, 'kb.document.archived', docId, {});
    return true;
  });
}

export async function listDocuments(db: Db, tenantId: string) {
  return all<{ id: string; title: string; source_type: string; make: string | null; model: string | null; year_from: number | null; year_to: number | null;
    status: string; version: number; updated_at: string; chunks: number; embedded: number }>(db,
    `SELECT d.id, d.title, d.source_type, d.make, d.model, d.year_from, d.year_to, d.status, d.version, d.updated_at,
       COUNT(c.id) AS chunks, COUNT(c.id) FILTER (WHERE c.embed_status = 'embedded') AS embedded
     FROM documents d LEFT JOIN chunks c ON c.doc_id = d.id WHERE d.tenant_id = ? GROUP BY d.id ORDER BY d.source_type, d.title`, tenantId);
}

/** Embeds pending chunks (and re-embeds chunks embedded under a different model). Run by the embed worker. */
export async function embedPendingChunks(db: Db, model: ModelProvider | null | undefined, limit = 64): Promise<{ embedded: number; failed: number }> {
  if (!model) return { embedded: 0, failed: 0 };
  const key = embedModelKey(model);
  const rows = await all<{ id: string; tenant_id: string; text: string; title: string; make: string | null; model: string | null; year_from: number | null }>(db,
    `SELECT c.id, c.tenant_id, c.text, d.title, c.make, c.model, c.year_from FROM chunks c JOIN documents d ON d.id = c.doc_id
     WHERE c.embed_status = 'pending' OR (c.embed_status = 'embedded' AND c.embed_model <> ?) ORDER BY c.created_at LIMIT ?`, key, limit);
  let embedded = 0, failed = 0;
  const byTenant = new Map<string, typeof rows>();
  for (const r of rows) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r]);
  for (const [tenantId, chunks] of byTenant) {
    const vectors = await embedTexts(makeGateway(db, model, tenantId), chunks.map((c) => `${c.title}. ${c.text}`), 'document');
    if (!vectors) { failed += chunks.length; continue; }
    for (const [i, c] of chunks.entries()) {
      await upsertVector(db, { tenantId, collection: KB_COLLECTION, model: key }, {
        id: c.id, text: c.text, embedding: vectors[i], metadata: { title: c.title }, make: c.make, vehicleModel: c.model,
      });
      await run(db, `UPDATE chunks SET embed_status = 'embedded', embed_model = ? WHERE id = ?`, key, c.id);
      embedded++;
    }
  }
  return { embedded, failed };
}

export interface VehicleRef { make: string; model: string; year: number }

/** Chunks that apply to this vehicle (make, model and year range match) or to every vehicle (no make). */
const VEHICLE_FILTER = `c.tenant_id = ? AND ((c.make IS NULL) OR (c.make = ? AND (c.model IS NULL OR c.model = ?)
  AND (c.year_from IS NULL OR c.year_from <= ?) AND (c.year_to IS NULL OR c.year_to >= ?)))`;

/**
 * Top passages for a question about one vehicle. Vector search when possible, full-text search otherwise.
 * Passages about other makes or models are never returned.
 */
export async function retrievePassages(db: Db, deps: GatewayDeps, tenantId: string, vehicle: VehicleRef, question: string, topK = 4): Promise<{ passages: Passage[]; method: 'vector' | 'text' | 'none' }> {
  const vp = [tenantId, vehicle.make, vehicle.model, vehicle.year, vehicle.year];
  const m = deps.model;
  if (m) {
    const key = embedModelKey(m);
    const ready = await get(db, `SELECT 1 FROM chunks c WHERE ${VEHICLE_FILTER} AND c.embed_status = 'embedded' AND c.embed_model = ? LIMIT 1`, ...vp, key);
    const q = ready ? await embedTexts(deps, [question], 'query') : null;
    if (q && q[0].length === EMBED_DIM) {
      const rows = await all<Passage & { doc_id: string; source_type: SourceType }>(db,
        `SELECT c.id, c.doc_id, d.title, d.source_type, c.text, c.make, c.model, 1 - (v.embedding <=> ?::vector) AS score
         FROM chunks c JOIN documents d ON d.id = c.doc_id AND d.status = 'active'
         JOIN vector_entries v ON v.tenant_id = c.tenant_id AND v.collection = ? AND v.model = ? AND v.id = c.id
         WHERE ${VEHICLE_FILTER} ORDER BY v.embedding <=> ?::vector LIMIT ?`,
        toVector(q[0]), KB_COLLECTION, key, ...vp, toVector(q[0]), topK);
      return { method: 'vector', passages: rows.map(toPassage) };
    }
  }
  // Full-text fallback: any of the question's words (OR), ranked by Postgres ts_rank; stemming maps squeaky -> squeak.
  const terms = [...new Set((question.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2))].slice(0, 16);
  if (!terms.length) return { method: 'none', passages: [] };
  const rows = await all<Passage & { doc_id: string; source_type: SourceType }>(db,
    `SELECT c.id, c.doc_id, d.title, d.source_type, c.text, c.make, c.model, ts_rank(c.tsv, to_tsquery('english', ?)) AS score
     FROM chunks c JOIN documents d ON d.id = c.doc_id AND d.status = 'active'
     WHERE ${VEHICLE_FILTER} AND c.tsv @@ to_tsquery('english', ?) ORDER BY score DESC LIMIT ?`,
    terms.join(' | '), ...vp, terms.join(' | '), topK);
  return { method: rows.length ? 'text' : 'none', passages: rows.map(toPassage) };
}

const toPassage = (r: Passage & { doc_id: string; source_type: SourceType }): Passage => ({
  id: r.id, docId: r.doc_id, title: r.title, sourceType: r.source_type, text: r.text, make: r.make, model: r.model, score: Number(Number(r.score).toFixed(4)),
});

/** Re-queues every chunk for embedding (after switching embedding model). */
export async function reembedAll(db: Db, tenantId: string): Promise<number> {
  const n = await run(db, `UPDATE chunks SET embed_status = 'pending' WHERE tenant_id = ?`, tenantId);
  kick('embed');
  return n;
}

