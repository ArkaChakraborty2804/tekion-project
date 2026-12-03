/** Public car-model photos (Wikimedia Commons, cached server-side). See lib/server/carphoto.ts. */
import { carPhoto, carPhotoBytes } from '../server/carphoto.ts';
import { API_HEADERS, HttpError, json, rt, type Handler } from './http.ts';

function parse(req: Request): { make: string; model: string; year: number } {
  const p = new URL(req.url).searchParams;
  const make = (p.get('make') ?? '').trim().slice(0, 40);
  const model = (p.get('model') ?? '').trim().slice(0, 40);
  const year = Number(p.get('year'));
  if (!make || !model || !Number.isInteger(year) || year < 1990 || year > 2100) throw new HttpError(400, 'make, model and year are required');
  return { make, model, year };
}

export const vehiclePhotoInfo: Handler = async (req) => {
  const { make, model, year } = parse(req);
  const info = await carPhoto(rt().db, make, model, year);
  if (!info) throw new HttpError(404, 'unknown model');
  const q = new URLSearchParams({ make, model, year: String(year) });
  return json(200, { src: info.found ? `/api/vehicle-photo/image?${q}` : null, credit: info.credit });
};

export const vehiclePhotoImage: Handler = async (req) => {
  const { make, model, year } = parse(req);
  const img = await carPhotoBytes(rt().db, make, model, year);
  if (!img) throw new HttpError(404, 'no photo');
  return new Response(new Uint8Array(img.bytes), { status: 200, headers: {
    ...API_HEADERS, 'Content-Type': img.type, 'Content-Length': String(img.bytes.length), 'Cache-Control': 'public, max-age=604800, immutable',
  } });
};
