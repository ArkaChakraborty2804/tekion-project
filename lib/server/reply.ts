/**
 * Customer reply page support: media intake for the reply page and Digital Garage.
 * Capability links live in links.ts (re-exported here for existing callers).
 */
import { randomUUID } from 'node:crypto';
import { get, run, tx } from './db.ts';
import { clock, DAY_MS } from './clock.ts';
import { audit } from './audit.ts';
import { caseFor, type Ctx } from './engine.ts';
import { validateUpload, MediaStore, type Accepted } from './media.ts';
import type { LinkContext } from './links.ts';

export { createCapabilityLink, resolveCapabilityLink, revokeCapabilityLink, LINK_TTL_HOURS, LINK_MAX_USES, type LinkContext } from './links.ts';

export const RETENTION_DAYS = { image: 90, audio: 30 } as const;

/** Stores an uploaded photo or audio note against the customer's open case (or a new problem case). */
export async function acceptUpload(ctx: Ctx, store: MediaStore, link: LinkContext, buf: Buffer, caps: { imageBytes: number; audioBytes: number }):
  Promise<{ ok: true; mediaId: string; caseId: string; kind: 'image' | 'audio'; strippedBytes: number; accepted: Accepted } | { ok: false; error: string }> {
  const acc = validateUpload(buf, caps);
  if ('error' in acc) return { ok: false, error: acc.error };
  const { caseId, saved } = await tx(ctx.db, async () => {
    const caseId = await openOrNewProblemCase(ctx, link);
    const days = acc.kind === 'image' ? RETENTION_DAYS.image : RETENTION_DAYS.audio;
    const retainUntil = new Date(clock.now().getTime() + days * DAY_MS);
    const saved = await store.save(link.tenantId, caseId, acc, retainUntil);
    await audit(ctx.db, link.tenantId, 'customer:reply_page', 'media.uploaded', saved.id, { kind: acc.kind, bytes: acc.bytes.length, stripped: acc.strippedBytes });
    return { caseId, saved };
  });
  return { ok: true, mediaId: saved.id, caseId, kind: acc.kind, strippedBytes: acc.strippedBytes, accepted: acc };
}

export async function openOrNewProblemCase(ctx: Ctx, link: LinkContext): Promise<string> {
  const existing = await get<{ id: string }>(ctx.db,
    `SELECT id FROM cases WHERE tenant_id = ? AND ownership_id = ? AND kind = 'problem' AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    link.tenantId, link.ownershipId);
  if (existing) return existing.id;
  return caseFor(ctx, link.tenantId, link.rooftopId, link.ownershipId, link.customerId, 'problem', 'P2',
    'Customer reported a vehicle problem', 'Sent from the Digital Garage or reply page (description, photo or sound). See the triage below.');
}
