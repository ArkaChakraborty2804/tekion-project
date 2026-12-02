/** JSON responses with strict headers. The simulator serves loopback only (next dev/start -H 127.0.0.1). */
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};
export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: HEADERS });
