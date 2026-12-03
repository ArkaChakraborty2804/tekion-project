/**
 * Sign in with Google (builder-security: established identity provider, no home-made passwords).
 *
 * The browser gets a Google ID token from Google Identity Services and posts it here once. We verify it against
 * Google's published keys (issuer, audience = our client id, expiry, verified email), then issue our own session:
 * a random 256-bit token in an HttpOnly cookie. Only its SHA-256 is stored, so a database leak cannot be replayed.
 *
 * A signed-in person's profile lists the cars whose DMS customer record carries their email address. A first-time
 * account with no cars gets two demo cars, created in the DMS Simulator (the dealer's system of record), which then
 * sends the usual signed deal.funded webhooks to TekOrbit.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Config } from './config.ts';
import { all, get, run, tx, type Db } from './db.ts';
import { OidcVerifier, type IdClaims } from './auth.ts';
import { audit } from './audit.ts';

export const SESSION_COOKIE = 'tk_session';
export const SESSION_DAYS = 7;
const TENANT_ID = 'tenant-demo';
const GOOGLE = { issuer: 'https://accounts.google.com', jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs' };

export interface Account { id: string; email: string; name: string; picture: string | null }
export interface ProfileCar { ownershipId: string; customerId: string; vin: string; year: number; make: string; model: string; rooftop: string; since: string }

export function googleVerifier(clientId: string, fetchImpl: typeof fetch = fetch): OidcVerifier {
  return new OidcVerifier({ issuer: GOOGLE.issuer, jwksUrl: GOOGLE.jwksUrl, audience: clientId }, fetchImpl,
    { extraIssuers: ['accounts.google.com'], realTime: true });
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Verifies the Google ID token and returns a new session token for the cookie (null when the token is not valid). */
export async function signInWithGoogle(db: Db, verifier: OidcVerifier, idToken: string): Promise<{ token: string; account: Account; isNew: boolean } | null> {
  if (idToken.length > 4096) return null;
  const claims: IdClaims | null = await verifier.verify(idToken);
  if (!claims?.email || !claims.emailVerified) return null;
  const email = claims.email;
  const now = new Date().toISOString();
  const token = randomBytes(32).toString('base64url');
  return tx(db, async () => {
    const existing = await get<{ id: string }>(db, 'SELECT id FROM accounts WHERE google_sub = ?', claims.sub);
    const id = existing?.id ?? randomUUID();
    const name = (claims.name ?? email.split('@')[0]).slice(0, 80);
    if (existing) {
      await run(db, 'UPDATE accounts SET email = ?, name = ?, picture = ?, last_login_at = ? WHERE id = ?', email, name, claims.picture ?? null, now, id);
    } else {
      await run(db, 'INSERT INTO accounts (id, google_sub, email, name, picture, created_at, last_login_at) VALUES (?,?,?,?,?,?,?)',
        id, claims.sub, email, name, claims.picture ?? null, now, now);
    }
    await run(db, 'INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?,?,?,?)',
      hash(token), id, now, new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString());
    await ensureStaffUser(db, id, name);
    await audit(db, TENANT_ID, `account:${id}`, existing ? 'account.sign_in' : 'account.created', id, {});
    return { token, account: { id, email, name, picture: claims.picture ?? null }, isNew: !existing };
  });
}

/**
 * Demo decision (owner-accepted): anyone signed in may open the dealer console, as a group admin of the synthetic
 * dealer group. A real deployment maps the dealer group's own SSO groups to roles instead.
 */
async function ensureStaffUser(db: Db, accountId: string, name: string): Promise<void> {
  await run(db, `INSERT INTO users (id, tenant_id, sub, name, role, rooftop_ids) VALUES (?,?,?,?,'group_admin','["*"]')
    ON CONFLICT (sub) DO UPDATE SET name = EXCLUDED.name`, `u-${accountId}`, TENANT_ID, staffSub(accountId), name);
}

export const staffSub = (accountId: string) => `account:${accountId}`;

/** The account behind a session cookie value, or null when missing, unknown or expired. */
export async function accountForSession(db: Db, token: string | undefined): Promise<Account | null> {
  if (!token || token.length > 100) return null;
  const row = await get<Account & { expires_at: string }>(db,
    'SELECT a.id, a.email, a.name, a.picture, s.expires_at FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?', hash(token));
  if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, picture: row.picture };
}

export async function signOut(db: Db, token: string | undefined): Promise<void> {
  if (token) await run(db, 'DELETE FROM sessions WHERE token_hash = ?', hash(token));
}

/** Cars currently owned by customers whose email matches the account's (a person can be a customer at two rooftops). */
export function profileCars(db: Db, account: Account): Promise<ProfileCar[]> {
  return all<ProfileCar>(db, `
    SELECT o.id AS "ownershipId", c.id AS "customerId", v.vin, v.year, v.make, v.model, r.name AS rooftop, o.started_at AS since
    FROM ownerships o JOIN customers c ON c.id = o.customer_id JOIN vehicles v ON v.vin = o.vin JOIN rooftops r ON r.id = o.rooftop_id
    WHERE o.tenant_id = ? AND lower(c.email) = lower(?) AND o.state IN ('active','snoozed','dormant')
    ORDER BY o.started_at DESC`, TENANT_ID, account.email);
}

export async function ownsCar(db: Db, account: Account, ownershipId: string): Promise<boolean> {
  return (await profileCars(db, account)).some((c) => c.ownershipId === ownershipId);
}

const DEMO_MODELS = [
  { make: 'Toyota', model: 'RAV4' }, { make: 'Honda', model: 'CR-V' }, { make: 'Toyota', model: 'Camry' },
  { make: 'Honda', model: 'Civic' }, { make: 'Toyota', model: 'Corolla' }, { make: 'Honda', model: 'Accord' },
];

/**
 * First sign-in with no cars on file: the DMS Simulator sells this person two cars (a recent one whose first service
 * is due, and an older one ready for its seasonal service bundle). The simulator then sends the signed webhooks, so
 * the cars arrive in TekOrbit the same way a real dealer's would. Runs once per account.
 */
export async function provisionDemoCars(db: Db, cfg: Config, account: Account, fetchImpl: typeof fetch = fetch): Promise<'started' | 'skipped'> {
  const claimed = await run(db, 'UPDATE accounts SET demo_cars_at = ? WHERE id = ? AND demo_cars_at IS NULL', new Date().toISOString(), account.id);
  if (!claimed) return 'skipped';
  if ((await profileCars(db, account)).length) return 'skipped';
  if (!cfg.dms.url) throw new Error('the DMS Simulator is not connected (DMS_WRITEBACK_URL is empty)');
  const seed = createHash('sha256').update(account.id).digest();
  const a = DEMO_MODELS[seed[0] % DEMO_MODELS.length];
  let b = DEMO_MODELS[seed[1] % DEMO_MODELS.length];
  if (b === a) b = DEMO_MODELS[(seed[1] + 1) % DEMO_MODELS.length];
  const who = { name: account.name, email: account.email };
  for (const [preset, car] of [['first-service', a], ['seasonal', b]] as const) {
    const res = await fetchImpl(`${cfg.dms.url.replace(/\/$/, '')}/api/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({ action: 'preset', preset, ...who, ...car }),
    });
    if (!res.ok) {
      await run(db, 'UPDATE accounts SET demo_cars_at = NULL WHERE id = ?', account.id); // let the next sign-in retry
      throw new Error(`DMS Simulator answered HTTP ${res.status}`);
    }
  }
  await audit(db, TENANT_ID, `account:${account.id}`, 'account.demo_cars', account.id, { models: [a, b].map((m) => `${m.make} ${m.model}`) });
  return 'started';
}
