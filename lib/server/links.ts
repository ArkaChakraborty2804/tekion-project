/**
 * Customer capability links: the secret URL that opens a customer's Digital Garage and reply page.
 *
 * SECURITY: a demo stand-in for reviewed customer authentication. The HTTP layer serves customer routes only when
 * explicitly enabled (see lib/api/customer.ts and docs/SECURITY.md).
 *
 * Tokens: 256-bit random, shown once, stored as SHA-256, journey (ownership) scoped, expiring, use-capped, revocable.
 * Links die with the journey: when an ownership ends (sold, closed) every link for it is revoked.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { get, run, tx, type Db } from './db.ts';
import { clock } from './clock.ts';
import { audit } from './audit.ts';
import { shared } from './shared.ts';

/** Links handed out by staff (console, demo). */
export const LINK_TTL_HOURS = 72;
/** Links embedded in emails live longer, so a reminder opened a week later still works. */
export const EMAIL_LINK_TTL_HOURS = 14 * 24;
export const LINK_MAX_USES = 50;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Upper bound for every new link's lifetime (24 h in the public demo mode). Shared across module copies. */
const ttlCap = shared('links.ttlCap', () => ({ hours: Number.POSITIVE_INFINITY }));
export function setLinkTtlCapHours(h: number): void { ttlCap.hours = h; }

export async function createCapabilityLink(db: Db, tenantId: string, ownershipId: string, ttlHours = LINK_TTL_HOURS): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(clock.now().getTime() + Math.min(ttlHours, ttlCap.hours) * 3600_000).toISOString();
  await tx(db, async () => {
    await run(db, `INSERT INTO capability_links (id, tenant_id, ownership_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?,?)`,
      randomUUID(), tenantId, ownershipId, sha(token), expiresAt, clock.iso());
    await audit(db, tenantId, 'system:links', 'link.issued', ownershipId, { expiresAt });
  });
  return { token, expiresAt };
}

export interface LinkContext { tenantId: string; ownershipId: string; customerId: string; rooftopId: string; linkId: string }

/**
 * Resolves a token to its journey and counts a use. Returns null for unknown, expired, revoked or exhausted links,
 * and for journeys that have ended (a previous owner never sees the car's data after a sale).
 */
export async function resolveCapabilityLink(db: Db, token: string): Promise<LinkContext | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await get<{ id: string; tenant_id: string; ownership_id: string; expires_at: string; revoked_at: string | null; uses: number }>(db,
    'SELECT id, tenant_id, ownership_id, expires_at, revoked_at, uses FROM capability_links WHERE token_hash = ?', sha(token));
  if (!row || row.revoked_at || row.uses >= LINK_MAX_USES) return null;
  if (new Date(row.expires_at).getTime() <= clock.now().getTime()) return null;
  const own = await get<{ customer_id: string; rooftop_id: string; state: string }>(db,
    'SELECT customer_id, rooftop_id, state FROM ownerships WHERE id = ?', row.ownership_id);
  if (!own || own.state === 'sold' || own.state === 'closed') return null;
  await run(db, 'UPDATE capability_links SET uses = uses + 1 WHERE id = ?', row.id);
  return { tenantId: row.tenant_id, ownershipId: row.ownership_id, customerId: own.customer_id, rooftopId: own.rooftop_id, linkId: row.id };
}

export async function revokeCapabilityLink(db: Db, tenantId: string, linkId: string, actor: string): Promise<void> {
  await run(db, 'UPDATE capability_links SET revoked_at = ? WHERE id = ? AND tenant_id = ?', clock.iso(), linkId, tenantId);
  await audit(db, tenantId, actor, 'link.revoked', linkId, {});
}

/** Revokes every live link for a journey (called when the ownership ends). Returns how many were revoked. */
export async function revokeJourneyLinks(db: Db, tenantId: string, ownershipId: string, actor: string): Promise<number> {
  const n = await run(db, 'UPDATE capability_links SET revoked_at = ? WHERE tenant_id = ? AND ownership_id = ? AND revoked_at IS NULL',
    clock.iso(), tenantId, ownershipId);
  if (n) await audit(db, tenantId, actor, 'links.revoked', ownershipId, { count: n });
  return n;
}
