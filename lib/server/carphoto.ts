/**
 * Real photos of the customer's car model from Wikimedia Commons. The server looks a photo up once per
 * make / model / year, keeps the bytes and the licence credit in Postgres, and serves them from our own origin,
 * so pages keep `img-src 'self'` and customers' browsers never call a third party.
 *
 * Only openly licensed photos are used (CC BY, CC BY-SA, CC0, public domain) and the credit is shown with the
 * photo, as those licences require. Lookups run only for models that exist in the vehicles table, so outside
 * callers cannot make the server fetch arbitrary searches.
 */
import type { Db } from './db.ts';
import { get, run } from './db.ts';

const API = 'https://commons.wikimedia.org/w/api.php';
// Wikimedia asks automated clients for a descriptive User-Agent. Generic on purpose: no personal details.
const USER_AGENT = 'TekOrbit-prototype/0.1 (hackathon demo; car model photos)';
const MAX_BYTES = 2 * 1024 * 1024;
const RETRY_MISS_MS = 7 * 24 * 3600 * 1000;
const OPEN_LICENCE = /^(cc[ -]by(-sa)?[ -]?[\d.]*|cc0|public domain|pd\b)/i;
// Skip shots that are not a plain exterior of the car.
const NOT_EXTERIOR = /interior|cockpit|dashboard|engine|motor\b|rear|trunk|boot|seat|wheel|badge|logo|emblem|detail|police|taxi|polizei|crash|wreck|race|rally|tuning|concept|prototype|interieur|innenraum/i;

export interface PhotoCredit { title: string; artist: string; license: string; licenseUrl: string | null; sourceUrl: string }
export interface CarPhoto { found: boolean; credit: PhotoCredit | null }
interface Row { found: boolean; content_type: string | null; bytes: Uint8Array | null; title: string | null; artist: string | null; license: string | null; license_url: string | null; source_url: string | null; fetched_at: string }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const keyOf = (make: string, model: string, year: number) => `${norm(make)}|${norm(model)}|${year}`;
const stripHtml = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/\s+/g, ' ').trim();

const inflight = new Map<string, Promise<Row | undefined>>();

/** Photo metadata (and whether one exists) for a model in our vehicles table. Undefined for unknown models. */
export async function carPhoto(db: Db, make: string, model: string, year: number): Promise<CarPhoto | undefined> {
  const row = await load(db, make, model, year);
  if (!row) return undefined;
  if (!row.found) return { found: false, credit: null };
  return { found: true, credit: { title: row.title!, artist: row.artist!, license: row.license!, licenseUrl: row.license_url, sourceUrl: row.source_url! } };
}

/** The cached image bytes, or undefined when there is no photo for this model. */
export async function carPhotoBytes(db: Db, make: string, model: string, year: number): Promise<{ type: string; bytes: Buffer } | undefined> {
  const row = await load(db, make, model, year);
  return row?.found && row.bytes ? { type: row.content_type!, bytes: Buffer.from(row.bytes) } : undefined;
}

async function load(db: Db, make: string, model: string, year: number): Promise<Row | undefined> {
  const key = keyOf(make, model, year);
  const cached = await get<Row>(db, 'SELECT * FROM vehicle_images WHERE key = ?', key);
  if (cached && (cached.found || Date.now() - Date.parse(cached.fetched_at) < RETRY_MISS_MS)) return cached;
  const known = await get<{ make: string; model: string }>(db,
    'SELECT make, model FROM vehicles WHERE lower(make) = lower(?) AND lower(model) = lower(?) LIMIT 1', make, model);
  if (!known) return undefined;
  let p = inflight.get(key);
  if (!p) {
    p = lookup(db, key, known.make, known.model, year).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

async function lookup(db: Db, key: string, make: string, model: string, year: number): Promise<Row | undefined> {
  let pick: Awaited<ReturnType<typeof search>> = undefined;
  try {
    pick = (await search(`${year} ${make} ${model}`, model, year)) ?? (await search(`${make} ${model}`, model, year));
  } catch (e) {
    console.warn('[carphoto] search failed', (e as Error).message);
    return undefined; // a network error is not a "no photo" answer: try again next time
  }
  let image: { type: string; bytes: Buffer } | null = null;
  if (pick) {
    try { image = await download(pick.url); } catch (e) { console.warn('[carphoto] download failed', (e as Error).message); return undefined; }
  }
  const now = new Date().toISOString();
  await run(db, `INSERT INTO vehicle_images (key, found, content_type, bytes, title, artist, license, license_url, source_url, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (key) DO UPDATE SET found = EXCLUDED.found, content_type = EXCLUDED.content_type,
    bytes = EXCLUDED.bytes, title = EXCLUDED.title, artist = EXCLUDED.artist, license = EXCLUDED.license,
    license_url = EXCLUDED.license_url, source_url = EXCLUDED.source_url, fetched_at = EXCLUDED.fetched_at`,
  key, !!image, image?.type ?? null, image?.bytes ?? null, pick?.title ?? null, pick?.artist ?? null, pick?.license ?? null,
  pick?.licenseUrl ?? null, pick?.sourceUrl ?? null, now);
  return get<Row>(db, 'SELECT * FROM vehicle_images WHERE key = ?', key);
}

interface Candidate { title: string; url: string; artist: string; license: string; licenseUrl: string | null; sourceUrl: string }

/** Model year written in a file title ("2019 Toyota Camry", "21 Honda CR-V"), if any. */
function titleYear(title: string): number | null {
  const four = title.match(/\b(19[5-9]\d|20[0-4]\d)\b/);
  if (four) return Number(four[1]);
  const two = title.match(/^File:(\d{2})[ _]/);
  return two ? 2000 + Number(two[1]) : null;
}

async function search(query: string, model: string, year: number): Promise<Candidate | undefined> {
  const q = new URLSearchParams({
    action: 'query', format: 'json', generator: 'search', gsrsearch: `${query} filetype:bitmap`, gsrnamespace: '6', gsrlimit: '20',
    prop: 'imageinfo', iiprop: 'url|mime|size|extmetadata', iiurlwidth: '960',
  });
  const res = await fetch(`${API}?${q}`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`commons search HTTP ${res.status}`);
  const pages = Object.values(((await res.json()) as any).query?.pages ?? {}) as any[];
  const wantModel = norm(model);
  const usable = pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((p) => ({ p, ii: p.imageinfo?.[0], meta: p.imageinfo?.[0]?.extmetadata ?? {}, y: titleYear(p.title) }))
    .filter(({ p, ii, meta, y }) => ii && /^image\/(jpeg|png)$/.test(ii.mime) && ii.thumburl && ii.width >= ii.height * 1.2 && ii.width >= 800
      && norm(p.title).includes(wantModel) && !NOT_EXTERIOR.test(p.title) && (/cross/i.test(model) || !/\bcross\b/i.test(p.title))
      && OPEN_LICENCE.test(String(meta.LicenseShortName?.value ?? ''))
      && (y === null || Math.abs(y - year) <= 4));
  // A photo dated close to the car's model year beats an undated one (an undated "Corolla" can be from 1970).
  const best = usable.find((c) => c.y !== null) ?? usable.find((c) => /front|vorne|avant/i.test(c.p.title)) ?? usable[0];
  if (!best) return undefined;
  return {
    title: best.p.title.replace(/^File:/, '').replace(/\.(jpe?g|png)$/i, ''),
    url: best.ii.thumburl,
    artist: stripHtml(String(best.meta.Artist?.value ?? 'Unknown author')).slice(0, 120) || 'Unknown author',
    license: String(best.meta.LicenseShortName.value),
    licenseUrl: best.meta.LicenseUrl?.value ?? null,
    sourceUrl: best.ii.descriptionurl,
  };
}

async function download(url: string): Promise<{ type: string; bytes: Buffer }> {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !['upload.wikimedia.org', 'thumb.wikimedia.org'].includes(u.hostname)) throw new Error(`unexpected image host ${u.hostname}`);
  const res = await fetch(u, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`image HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (!/^image\/(jpeg|png)$/.test(type)) throw new Error(`unexpected image type ${type}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error('image too large');
  return { type, bytes };
}
