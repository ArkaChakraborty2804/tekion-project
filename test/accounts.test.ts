/** Sign in with Google: ID-token checks, sessions, and the cookie acting as the demo dealer principal. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { openDb, closeDb, run } from '../lib/server/db.ts';
import { accountForSession, googleVerifier, profileCars, SESSION_COOKIE, signInWithGoogle, signOut } from '../lib/server/accounts.ts';
import { authenticate } from '../lib/server/auth.ts';
import type { Config } from '../lib/server/config.ts';

const CLIENT = '1234-test.apps.googleusercontent.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const jwks = (async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })) as unknown as typeof fetch;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(over: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = b64({ iss: 'https://accounts.google.com', aud: CLIENT, sub: 'g-1', email: 'ana@example.test', email_verified: true, name: 'Ana Diaz', exp: now + 600, iat: now, ...over });
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

test('google sign-in: verifies the token, opens a session that authenticates as a dealer, and lists the person\'s cars', async () => {
  const db = await openDb();
  try {
    const v = googleVerifier(CLIENT, jwks);
    assert.equal(await signInWithGoogle(db, v, idToken({ aud: 'someone-else' })), null, 'wrong audience');
    assert.equal(await signInWithGoogle(db, v, idToken({ iss: 'https://evil.example' })), null, 'wrong issuer');
    assert.equal(await signInWithGoogle(db, v, idToken({ email_verified: false })), null, 'unverified email');
    assert.equal(await signInWithGoogle(db, v, idToken({ exp: Math.floor(Date.now() / 1000) - 5 })), null, 'expired');
    assert.equal(await signInWithGoogle(db, v, idToken().slice(0, -4) + 'AAAA'), null, 'bad signature');

    const signed = await signInWithGoogle(db, v, idToken({ iss: 'accounts.google.com' }));
    assert.ok(signed?.isNew);
    assert.equal((await accountForSession(db, signed.token))?.email, 'ana@example.test');
    assert.equal(await accountForSession(db, 'not-a-session'), null);

    const cfg = { googleClientId: CLIENT, authTestBypass: false } as Config;
    const p = await authenticate({ db, cfg, verifier: v }, { cookie: `other=1; ${SESSION_COOKIE}=${signed.token}` });
    assert.equal(p?.role, 'group_admin');
    assert.equal(await authenticate({ db, cfg, verifier: v }, { cookie: `${SESSION_COOKIE}=forged` }), null);

    await run(db, `INSERT INTO tenants (id, name) VALUES ('tenant-demo', 'T')`);
    await run(db, `INSERT INTO rooftops (id, tenant_id, name, tz, phone) VALUES ('r1', 'tenant-demo', 'Riverside', 'UTC', '+1')`);
    await run(db, `INSERT INTO customers (id, tenant_id, rooftop_id, party_id, full_name, email, tz, created_at) VALUES ('c1','tenant-demo','r1','P1','Ana','ANA@example.test','UTC','2026-01-01'), ('c2','tenant-demo','r1','P2','Bo','bo@example.test','UTC','2026-01-01')`);
    await run(db, `INSERT INTO vehicles (vin, tenant_id, make, model, year) VALUES ('V1','tenant-demo','Toyota','Camry',2022), ('V2','tenant-demo','Honda','Civic',2021)`);
    await run(db, `INSERT INTO ownerships (id, tenant_id, rooftop_id, vin, customer_id, state, started_at, updated_at) VALUES ('o1','tenant-demo','r1','V1','c1','active','2026-01-01','2026-01-01'), ('o2','tenant-demo','r1','V2','c2','active','2026-01-01','2026-01-01')`);
    assert.deepEqual((await profileCars(db, signed.account)).map((c) => c.vin), ['V1'], 'matched by email, case-insensitive; not other people\'s cars');

    await signOut(db, signed.token);
    assert.equal(await accountForSession(db, signed.token), null);
  } finally {
    await closeDb(db);
  }
});
