/** Sign in with Google, the signed-in person's profile (their cars), and opening a car's Digital Garage. */
import { get } from '../server/db.ts';
import { accountForSession, ownsCar, profileCars, provisionDemoCars, SESSION_COOKIE, SESSION_DAYS, signInWithGoogle, signOut, type Account } from '../server/accounts.ts';
import { cookieValue } from '../server/auth.ts';
import { createCapabilityLink } from '../server/links.ts';
import { HttpError, json, limiters, peer, readJson, rt, type Handler } from './http.ts';

const SETUP_WINDOW_MS = 3 * 60_000;

function sessionCookie(value: string, maxAge: number): string {
  const secure = rt().cfg.publicBaseUrl.startsWith('https://') ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

const tokenOf = (req: Request) => cookieValue(req.headers.get('cookie') ?? undefined, SESSION_COOKIE);

/** State-changing calls must come from our own pages (on top of SameSite=Lax cookies). */
function sameOrigin(req: Request): void {
  const origin = req.headers.get('origin');
  if (!origin) throw new HttpError(403, 'missing origin');
  const host = new URL(origin).host;
  if (host !== new URL(rt().cfg.publicBaseUrl).host && host !== req.headers.get('host')) throw new HttpError(403, 'cross-origin request refused');
}

async function profile(account: Account) {
  const r = rt();
  const cars = await profileCars(r.db, account);
  const started = (await get<{ demo_cars_at: string | null }>(r.db, 'SELECT demo_cars_at FROM accounts WHERE id = ?', account.id))?.demo_cars_at;
  const settingUp = !cars.length && !!started && Date.now() - Date.parse(started) < SETUP_WINDOW_MS;
  return { account: { name: account.name, email: account.email, picture: account.picture }, cars, settingUp };
}

function startDemoCars(account: Account): void {
  const r = rt();
  provisionDemoCars(r.db, r.cfg, account).catch((e) => console.error('[accounts] demo cars failed:', (e as Error).message));
}

export const authSession: Handler = async (req) => {
  const r = rt();
  const account = r.cfg.googleClientId ? await accountForSession(r.db, tokenOf(req)) : null;
  return json(200, { googleClientId: r.cfg.googleClientId || null, ...(account ? await profile(account) : { account: null, cars: [], settingUp: false }) });
};

export const authGoogle: Handler = async (req) => {
  const r = rt();
  if (!r.google) throw new HttpError(404, 'Google sign-in is not configured');
  sameOrigin(req);
  if (!limiters.customer.allow(peer(req))) throw new HttpError(429, 'slow down');
  const credential = (await readJson(req)).credential;
  if (typeof credential !== 'string' || !credential) throw new HttpError(422, 'credential required');
  const signed = await signInWithGoogle(r.db, r.google, credential);
  if (!signed) throw new HttpError(401, 'Google sign-in could not be verified');
  const body = await profile(signed.account);
  if (!body.cars.length && !body.settingUp) { startDemoCars(signed.account); body.settingUp = true; }
  const res = json(200, body);
  res.headers.append('Set-Cookie', sessionCookie(signed.token, SESSION_DAYS * 86_400));
  return res;
};

export const authLogout: Handler = async (req) => {
  sameOrigin(req);
  await signOut(rt().db, tokenOf(req));
  const res = json(200, { ok: true });
  res.headers.append('Set-Cookie', sessionCookie('', 0));
  return res;
};

/** Opens the Digital Garage for one of the signed-in person's own cars. */
export const myCarGarage: Handler = async (req, { id }) => {
  const r = rt();
  sameOrigin(req);
  const account = await accountForSession(r.db, tokenOf(req));
  if (!account) throw new HttpError(401, 'sign in first');
  if (!(await ownsCar(r.db, account, id))) throw new HttpError(404, 'not your car');
  const link = await createCapabilityLink(r.db, 'tenant-demo', id);
  return json(200, { garageUrl: `/garage/${link.token}` });
};
